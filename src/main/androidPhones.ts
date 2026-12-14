// App Studio's two Android phones on this computer (src/shared/androidPreview.ts):
// the SDK's emulator, adb and Gradle, run for real. The decisions are in
// androidPhonesCore.ts; the picture stream is androidStreamProcess.ts.
//
// Safety:
//   - only Evani.App's own virtual devices, in Evani.App's own folder
//     (%LOCALAPPDATA%\VibeDeck\android\avd); other AVDs are never touched
//   - every adb call names its phone (-s emulator-<port>), so a phone or tablet
//     plugged into this computer is never used
//   - the release build is only installed, never built or signed here; the
//     debug build is the project's own Gradle "assembleDebug" (with the
//     properties its preview settings give), never a release task
//
// No Electron here: the live check (scripts/app-studio-android-live.mjs) runs it in plain Node.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { findAndroidHome, findJavaHome } from './appStudioBuild'
import { findNode, killTree, runCapacitor, runTool, toolEnv, type RunResult } from './appStudioDev'
import {
  CONSOLE_PORTS,
  OUR_AVDS,
  PhoneStartError,
  accelUsable,
  anrWaitButton,
  avdFiles,
  createPhoneFleet,
  emulatorPorts,
  foregroundPackage,
  healthPermissions,
  installedVersion,
  launchActivity,
  parseDiscovery,
  parseIni,
  parseOutputMetadata,
  parseUiDump,
  pickSystemImage,
  quietPhoneCommand,
  refreshAvdConfig,
  type DiscoveryEntry,
  type FleetDeps,
  type PhoneFleet,
  type ReleaseCandidate,
  type RunningPhone,
  type UiNode
} from './androidPhonesCore'
import type { AndroidPreviewSettings, PreviewCookie, ScreenProbe } from '../shared/previewManifest'
import type { PrepDeps } from './appStudioPrepCore'
import { connectEmulator } from './emulatorGrpc'

const isWindows = process.platform === 'win32'
const exe = (name: string) => (isWindows ? `${name}.exe` : name)

// ---- The tools ----

export interface AndroidTools {
  sdk: string
  emulator: string
  adb: string
  avdHome: string // Evani.App's own virtual devices
  home: string // Evani.App's Android folder (records, logs)
  images: string[] // "android-34/google_apis/x86_64"
  aapt2?: string
}

export function vibedeckAndroidHome(env: NodeJS.ProcessEnv = process.env): string {
  return isWindows && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'VibeDeck', 'android') : path.join(os.homedir(), '.vibedeck', 'android')
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

export function findTools(env: NodeJS.ProcessEnv = process.env): AndroidTools | null {
  const sdk = findAndroidHome(env)
  if (!sdk) return null
  const emulator = path.join(sdk, 'emulator', exe('emulator'))
  const adb = path.join(sdk, 'platform-tools', exe('adb'))
  if (!fs.existsSync(emulator) || !fs.existsSync(adb)) return null
  const images: string[] = []
  for (const api of listDirs(path.join(sdk, 'system-images')))
    for (const tag of listDirs(path.join(sdk, 'system-images', api)))
      for (const abi of listDirs(path.join(sdk, 'system-images', api, tag))) if (fs.existsSync(path.join(sdk, 'system-images', api, tag, abi, 'system.img'))) images.push(`${api}/${tag}/${abi}`)
  const bt = listDirs(path.join(sdk, 'build-tools'))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((v) => path.join(sdk, 'build-tools', v, exe('aapt2')))
    .find((f) => fs.existsSync(f))
  const home = vibedeckAndroidHome(env)
  return { sdk, emulator, adb, avdHome: path.join(home, 'avd'), home, images, ...(bt ? { aapt2: bt } : {}) }
}

export function androidEnv(t: AndroidTools): Record<string, string> {
  return toolEnv({ ANDROID_HOME: t.sdk, ANDROID_SDK_ROOT: t.sdk, ANDROID_AVD_HOME: t.avdHome })
}

function run(t: AndroidTools, file: string, args: string[], timeoutMs = 60_000, cwd?: string): Promise<RunResult> {
  return runTool(file, args, { cwd: cwd ?? t.home, env: androidEnv(t), timeoutMs })
}

// adb, always for one phone.
export async function adb(t: AndroidTools, serial: string, args: string[], timeoutMs = 60_000): Promise<string> {
  if (!/^emulator-\d+$/.test(serial)) throw new Error('Only App Studio’s own phones are used.')
  fs.mkdirSync(t.home, { recursive: true })
  const r = await run(t, t.adb, ['-s', serial, ...args], timeoutMs)
  if (r.timedOut) throw new Error(`adb ${args[0]} took too long`)
  if (r.code !== 0) throw new Error(r.output.trim().split(/\r?\n/).slice(-3).join(' ') || `adb ${args[0]} failed`)
  return r.output
}

export const shell = (t: AndroidTools, serial: string, command: string, timeoutMs = 30_000) => adb(t, serial, ['shell', command], timeoutMs)

// ---- Can this computer run the emulator? (asked once) ----

let accel: Promise<{ ok: boolean; detail: string }> | null = null

export function checkHypervisor(t: AndroidTools): Promise<{ ok: boolean; detail: string }> {
  if (!accel) {
    fs.mkdirSync(t.home, { recursive: true })
    accel = run(t, t.emulator, ['-accel-check'], 30_000).then(
      (r) => accelUsable(r.output),
      (e) => ({ ok: false, detail: (e as Error).message })
    )
    accel.then((a) => !a.ok && (accel = null))
  }
  return accel
}

// ---- The fleet's real calls ----

const discoveryDirs = () => [...new Set([path.join(os.tmpdir(), 'avd', 'running'), ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Temp', 'avd', 'running')] : [])])]

export function readDiscovery(): DiscoveryEntry[] {
  const out: DiscoveryEntry[] = []
  for (const dir of discoveryDirs()) {
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      try {
        const e = parseDiscovery(name, fs.readFileSync(path.join(dir, name), 'utf8'))
        if (e && !out.some((x) => x.pid === e.pid)) out.push(e)
      } catch {
        // being written
      }
    }
  }
  return out
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(400, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// Is this process an emulator? (A process id can be reused by something else.)
async function isEmulatorProcess(pid: number): Promise<boolean> {
  if (!pidAlive(pid)) return false
  if (!isWindows) return true
  const r = await runTool('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { cwd: os.tmpdir(), timeoutMs: 10_000 }).catch(() => null)
  return !!r && /"(qemu-system[^"]*|emulator[^"]*)\.exe"/i.test(r.output)
}

// Emulator processes started for Evani.App's phones, found by their command line
// (for ones whose discovery file is gone).
export async function phoneProcesses(): Promise<{ pid: number; avd: string }[]> {
  const r = isWindows
    ? await runTool(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name like 'qemu-system%' or Name like 'emulator%'\" | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.CommandLine }"],
        { cwd: os.tmpdir(), timeoutMs: 30_000 }
      ).catch(() => null)
    : await runTool('ps', ['-eo', 'pid=,args='], { cwd: os.tmpdir(), timeoutMs: 15_000 }).catch(() => null)
  const out: { pid: number; avd: string }[] = []
  for (const line of (r?.output ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+.*?-avd\s+"?(VibeDeck_Phone_\d+)"?(\s|$)/.exec(line)
    if (m && OUR_AVDS.has(m[2]) && /emulator|qemu-system/i.test(line)) out.push({ pid: Number(m[1]), avd: m[2] })
  }
  return out
}

// profile: this Evani.App's data folder (its phones are written down with it).
export function fleetDeps(t: AndroidTools, o: { log?: (line: string) => void; profile?: string } = {}): FleetDeps {
  const recordsFile = path.join(t.home, 'running.json')
  const checked = new Map<number, boolean>()
  return {
    profile: o.profile ? path.resolve(o.profile).toLowerCase() : '',
    async ensureAvd(avd) {
      const dir = path.join(t.avdHome, `${avd}.avd`)
      const config = path.join(dir, 'config.ini')
      const marker = path.join(dir, 'vibedeck-started')
      // The emulator rewrites config.ini as "key = value": read it as an ini.
      let sysdir = ''
      try {
        sysdir = parseIni(fs.readFileSync(config, 'utf8'))['image.sysdir.1'] ?? ''
      } catch {
        sysdir = ''
      }
      const imageThere = !!sysdir && fs.existsSync(path.join(t.sdk, sysdir, 'system.img'))
      if (!imageThere || !fs.existsSync(path.join(t.avdHome, `${avd}.ini`))) {
        const image = pickSystemImage(t.images)
        if (!image) throw new PhoneStartError('no-image', 'There’s no Android system image to make a phone from.')
        if (sysdir && !imageThere) {
          // Its system image was removed: the phone's data belongs to that image, so it starts afresh.
          for (const f of fs.readdirSync(dir)) if (!/^config\.ini$/i.test(f)) fs.rmSync(path.join(dir, f), { recursive: true, force: true })
        }
        fs.mkdirSync(dir, { recursive: true })
        const files = avdFiles({ name: avd, dir, image })
        fs.writeFileSync(path.join(t.avdHome, `${avd}.ini`), files.ini)
        fs.writeFileSync(config, files.config)
        o.log?.(`made the phone ${avd} (Android ${image.api}, ${image.tag})`)
      } else {
        // A phone made earlier: its hardware settings brought up to date (its data stays).
        const updated = refreshAvdConfig(fs.readFileSync(config, 'utf8'))
        if (updated) {
          fs.writeFileSync(config, updated)
          o.log?.(`updated the phone ${avd}'s settings`)
        }
      }
      return { firstBoot: !fs.existsSync(marker) }
    },
    async busyPorts() {
      const busy = new Set<number>()
      const devices = await runTool(t.adb, ['devices'], { cwd: t.home, env: androidEnv(t), timeoutMs: 20_000 }).catch(() => null)
      for (const p of emulatorPorts(devices?.output ?? '')) busy.add(p)
      for (const e of readDiscovery()) if (pidAlive(e.pid)) busy.add(e.consolePort)
      for (const p of CONSOLE_PORTS) {
        if (busy.has(p)) continue
        const taken = (await answers(p)) || (await answers(p + 1)) || (await answers(8000 + p))
        if (!taken) break
        busy.add(p)
      }
      return [...busy]
    },
    spawn(args) {
      fs.mkdirSync(t.home, { recursive: true })
      const child = spawn(t.emulator, args, { cwd: t.home, env: androidEnv(t), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      let exited = false
      const onData = (b: Buffer) => {
        output = (output + b.toString('utf8')).slice(-64_000)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      const listeners: ((code: number | null) => void)[] = []
      child.on('exit', (code) => {
        exited = true
        for (const l of listeners) l(code)
      })
      child.on('error', (e) => {
        output += `\nERROR | ${e.message}`
        exited = true
      })
      return {
        pid: child.pid ?? 0,
        output: () => output,
        exited: () => exited,
        onExit: (cb) => {
          if (exited) cb(child.exitCode)
          else listeners.push(cb)
        }
      }
    },
    discovery: async () => readDiscovery(),
    async booted(p) {
      const out = await shell(t, p.serial, 'getprop sys.boot_completed', 10_000)
      return out.trim() === '1'
    },
    async afterBoot(p) {
      // Awake, unlocked, and no "isn't responding" pop-ups over the app.
      await shell(
        t,
        p.serial,
        'settings put system screen_off_timeout 2147483647; svc power stayon true; settings put global hide_error_dialogs 1; settings put secure immersive_mode_confirmations confirmed; wm dismiss-keyguard; input keyevent 224',
        30_000
      ).catch(() => '')
      fs.writeFileSync(path.join(t.avdHome, `${p.avd}.avd`, 'vibedeck-started'), new Date().toISOString())
      // Google's apps the preview doesn't need, switched off so they don't crowd out the app.
      await shell(t, p.serial, quietPhoneCommand(), 90_000).catch(() => '')
      // The network comes up a little after Android says it has started: an app opened before then shows its offline page.
      for (let i = 0; i < 15; i++) {
        const out = await shell(t, p.serial, 'ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1 && echo up || echo down', 10_000).catch(() => 'down')
        if (out.trim().endsWith('up')) break
        await new Promise((r) => setTimeout(r, 1500))
      }
    },
    async ping(p) {
      const c = connectEmulator({ port: p.grpcPort, ...(p.token ? { token: p.token } : {}) })
      try {
        await c.status(5000)
      } finally {
        c.close()
      }
    },
    processes: () => phoneProcesses(),
    every(ms, fn) {
      const h = setInterval(fn, ms)
      h.unref?.()
      return { cancel: () => clearInterval(h) }
    },
    async askToStop(p) {
      await adb(t, p.serial, ['emu', 'kill'], 15_000).catch(() => '')
    },
    async kill(pid) {
      checked.delete(pid)
      await killTree(pid)
    },
    owner: process.pid,
    async ownerAlive(pid) {
      if (pid === process.pid) return true
      if (!pidAlive(pid)) return false
      if (!isWindows) return true
      const r = await runTool('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { cwd: os.tmpdir(), timeoutMs: 10_000 }).catch(() => null)
      // Couldn't tell: its phones are left alone (they stop themselves when nothing talks to them).
      if (!r) return true
      return /"(electron|node|evani|vibedeck)[^"]*\.exe"/i.test(r.output)
    },
    async alive(pid) {
      if (!pidAlive(pid)) return false
      let ok = checked.get(pid)
      if (ok === undefined) {
        ok = await isEmulatorProcess(pid)
        checked.set(pid, ok)
      }
      return ok
    },
    records: {
      read() {
        try {
          const list = JSON.parse(fs.readFileSync(recordsFile, 'utf8'))
          return Array.isArray(list) ? list.filter((r) => r && OUR_AVDS.has(r.avd)) : []
        } catch {
          return []
        }
      },
      write(list) {
        fs.mkdirSync(t.home, { recursive: true })
        const temp = `${recordsFile}.${process.pid}.tmp`
        fs.writeFileSync(temp, JSON.stringify(list, null, 1))
        fs.renameSync(temp, recordsFile)
      }
    },
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: o.log
  }
}

export function createFleet(t: AndroidTools, o: { log?: (line: string) => void; profile?: string } = {}): PhoneFleet {
  return createPhoneFleet(fleetDeps(t, o))
}

// The process ids in the records file (for a last-moment kill if Evani.App quits while starting).
// This process's own phones as written down (other Evani.App copies' phones aren't its to stop).
export function recordedPids(t: AndroidTools): number[] {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(t.home, 'running.json'), 'utf8')) as RunningPhone[]
    return list.filter((r) => r && r.owner === process.pid).flatMap((r) => [r.qemuPid, r.launcherPid].filter((x): x is number => !!x))
  } catch {
    return []
  }
}

// ---- Apps on a phone ----

export async function installApk(t: AndroidTools, p: RunningPhone, apk: string, pkg: string, onLine?: (l: string) => void): Promise<void> {
  const tryInstall = () => adb(t, p.serial, ['install', '-r', '-d', '-t', apk], 5 * 60_000)
  try {
    onLine?.(`Installing ${path.basename(apk)}…`)
    await tryInstall()
  } catch (e) {
    const msg = (e as Error).message
    // Signed with another key than the copy on the phone: replace it (this phone is App Studio's own).
    if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match|INSTALL_FAILED_VERSION_DOWNGRADE/i.test(msg)) {
      onLine?.('The phone had a differently signed copy; replacing it.')
      await adb(t, p.serial, ['uninstall', pkg], 60_000).catch(() => '')
      await tryInstall()
    } else throw e
  }
}

export async function appVersionOnPhone(t: AndroidTools, p: RunningPhone, pkg: string): Promise<{ versionCode: number; versionName: string } | null> {
  const out = await shell(t, p.serial, `dumpsys package ${pkg} | grep -E "versionCode|versionName"`, 20_000).catch(() => '')
  return installedVersion(out)
}

// Opens the app (closing what's in front of it: another app's set-up screen, a
// permission prompt) and waits until it's the app in front.
export async function launchApp(t: AndroidTools, p: RunningPhone, pkg: string, o: { restart?: boolean } = {}): Promise<void> {
  const resolved = launchActivity(await shell(t, p.serial, `cmd package resolve-activity --brief ${pkg}`, 20_000).catch(() => ''), pkg)
  if (!resolved) throw new Error(`The app ${pkg} isn’t on the phone.`)
  if (o.restart) await shell(t, p.serial, `am force-stop ${pkg}`, 20_000).catch(() => '')
  await shell(t, p.serial, `am start -W -n ${resolved}`, 60_000)
  await bringToFront(t, p, pkg)
}

// The demo as a set-up user has it: the Health Connect access the app asks for, granted.
export async function grantHealthAccess(t: AndroidTools, p: RunningPhone, pkg: string): Promise<number> {
  const perms = healthPermissions(await shell(t, p.serial, `dumpsys package ${pkg}`, 30_000).catch(() => ''))
  if (!perms.length) return 0
  await shell(t, p.serial, `${perms.map((x) => `pm grant ${pkg} ${x} >/dev/null 2>&1`).join('; ')}; true`, 60_000).catch(() => '')
  return perms.length
}

// The app in front (null when the phone didn't say).
export async function frontPackage(t: AndroidTools, p: RunningPhone): Promise<string | null> {
  return foregroundPackage(await shell(t, p.serial, 'dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity"', 20_000).catch(() => ''))
}

// Something else in front (Health Connect's introduction, a system dialog): Back, a few times.
export async function bringToFront(t: AndroidTools, p: RunningPhone, pkg: string, tries = 4): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, i ? 900 : 1500))
    const front = await frontPackage(t, p)
    if (front === pkg) return true
    if (front === 'android' || front === null) {
      // A system "isn't responding" dialog: Wait.
      const wait = anrWaitButton(await uiDump(t, p).catch(() => []))
      if (wait) {
        await shell(t, p.serial, `input tap ${wait.x} ${wait.y}`).catch(() => '')
        continue
      }
    }
    await shell(t, p.serial, 'input keyevent 4', 15_000).catch(() => '')
  }
  return (await frontPackage(t, p)) === pkg
}

export async function uiDump(t: AndroidTools, p: RunningPhone): Promise<UiNode[]> {
  const out = await adb(t, p.serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], 30_000)
  return parseUiDump(out)
}

export async function reversePort(t: AndroidTools, p: RunningPhone, devicePort: number, hostPort: number): Promise<void> {
  await adb(t, p.serial, ['reverse', `tcp:${devicePort}`, `tcp:${hostPort}`], 20_000)
}

// ---- The debug app's web page, through the DevTools protocol ----

export interface PageDevtools {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  evaluate(expression: string): Promise<unknown>
  close(): void
  readonly closed: boolean
}

// The debug build's WebView answers on an abstract socket named after its process.
export async function connectPage(t: AndroidTools, p: RunningPhone, pkg: string, timeoutMs = 30_000): Promise<PageDevtools> {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const pid = (await shell(t, p.serial, `pidof ${pkg}`, 10_000)).trim().split(/\s+/)[0]
      if (!/^\d+$/.test(pid)) throw new Error('the app isn’t running')
      const sockets = await shell(t, p.serial, 'cat /proc/net/unix | grep -a devtools_remote', 10_000).catch(() => '')
      const name = sockets.match(new RegExp(`@(webview_devtools_remote_${pid})\\b`))?.[1] ?? sockets.match(/@(\S*devtools_remote\S*)/)?.[1]
      if (!name) throw new Error('the app’s web view isn’t open for debugging yet')
      const port = Number((await adb(t, p.serial, ['forward', 'tcp:0', `localabstract:${name}`], 15_000)).trim())
      if (!port) throw new Error('adb didn’t open a port')
      const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl?: string }[]
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl)
      if (!page?.webSocketDebuggerUrl) throw new Error('no page yet')
      return await openDevtools(page.webSocketDebuggerUrl)
    } catch (e) {
      lastError = (e as Error).message
      await new Promise((r) => setTimeout(r, 800))
    }
  }
  throw new Error(`Couldn’t reach the app’s page: ${lastError}`)
}

function openDevtools(url: string): Promise<PageDevtools> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    let closed = false
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
    const fail = (e: Error) => {
      closed = true
      for (const x of pending.values()) x.reject(e)
      pending.clear()
    }
    const api: PageDevtools = {
        get closed() {
          return closed
        },
        send(method, params = {}) {
          return new Promise((res, rej) => {
            if (closed) return rej(new Error('The page’s connection closed.'))
            const n = ++id
            pending.set(n, { resolve: res, reject: rej })
            ws.send(JSON.stringify({ id: n, method, params }))
            setTimeout(() => {
              if (pending.delete(n)) rej(new Error(`${method} timed out`))
            }, 20_000)
          })
        },
        async evaluate(expression) {
          const r = (await api.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } }
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'The page’s script failed.')
          return r.result?.value
        },
        close() {
          closed = true
          try {
            ws.close()
          } catch {
            // gone
          }
        }
      }
    ws.onopen = () => resolve(api)
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } }
        if (!m.id) return
        const x = pending.get(m.id)
        if (!x) return
        pending.delete(m.id)
        if (m.error) x.reject(new Error(m.error.message || 'DevTools error'))
        else x.resolve(m.result ?? {})
      } catch {
        // not for us
      }
    }
    ws.onerror = () => {
      if (!closed && !id) reject(new Error('Couldn’t open the page’s DevTools connection.'))
      fail(new Error('The page’s connection failed.'))
    }
    ws.onclose = () => fail(new Error('The page’s connection closed.'))
  })
}

// runPanePrep's calls (appStudioPrepCore.ts) for the debug app's page.
export function devtoolsPrepDeps(dt: PageDevtools, o: { step: (label: string) => void; cancelled: () => boolean }): PrepDeps {
  return {
    step: o.step,
    setCookies: async (origin: string, cookies: PreviewCookie[]) => {
      for (const c of cookies) await dt.send('Network.setCookie', { url: origin, name: c.name, value: c.value, path: c.path ?? '/' }).catch(() => ({}))
    },
    addInitScript: async (source: string) => {
      try {
        await dt.send('Page.enable')
        const r = (await dt.send('Page.addScriptToEvaluateOnNewDocument', { source })) as { identifier?: string }
        return !!r.identifier
      } catch {
        return false
      }
    },
    runInPage: (source: string) => dt.evaluate(source),
    load: async (url: string) => {
      try {
        await dt.send('Page.enable').catch(() => ({}))
        const r = (await dt.send('Page.navigate', { url })) as { errorText?: string }
        if (r.errorText) return { error: r.errorText }
        // Until the new document is there and finished.
        const deadline = Date.now() + 30_000
        await new Promise((res) => setTimeout(res, 300))
        while (Date.now() < deadline) {
          const state = await dt.evaluate('document.readyState').catch(() => null)
          if (state === 'complete' || state === 'interactive') return {}
          await new Promise((res) => setTimeout(res, 250))
        }
        return {}
      } catch (e) {
        return { error: (e as Error).message }
      }
    },
    probe: async (source: string) => (await dt.evaluate(source)) as ScreenProbe | null,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    cancelled: o.cancelled
  }
}

// ---- Builds ----

export interface DebugBuild {
  apk: string
  pkg: string
  versionName?: string
}

// Gradle's arguments for the debug build. --no-daemon, like the other builds
// (appStudioBuild.ts, appStudioReview.ts): otherwise Gradle and Kotlin leave
// background processes of 1-2 GB each running for hours afterwards.
export function debugGradleArgs(gradleArgs: string[] | undefined): string[] {
  return ['assembleDebug', ...(gradleArgs ?? []), '--no-daemon', '--console=plain']
}

// The project's own debug build of the working copy: Capacitor's sync, the
// preview settings' prepare script (given the build's address), Gradle's assembleDebug.
export async function buildDebug(o: {
  appDir: string
  settings: AndroidPreviewSettings | null
  capacitor: boolean
  deviceUrl?: string
  onLine?: (line: string) => void
  signal?: AbortSignal
}): Promise<DebugBuild> {
  const androidDir = path.join(o.appDir, 'android')
  const gradlew = path.join(androidDir, isWindows ? 'gradlew.bat' : 'gradlew')
  if (!fs.existsSync(gradlew)) throw new Error('The app has no Android project with a Gradle wrapper (android/gradlew).')
  const settings = o.settings?.debug
  const tail = (r: RunResult) => r.output.trim().split(/\r?\n/).slice(-25).join('\n')
  if (o.capacitor && settings?.sync !== false) {
    o.onLine?.('Capacitor: copying the app into the Android project (npx cap sync android)…')
    const r = await runCapacitor(o.appDir, ['sync', 'android'], { onLine: (l) => o.onLine?.(l), signal: o.signal, timeoutMs: 10 * 60_000 })
    if (r.cancelled) throw new Error('Stopped.')
    if (r.code !== 0) throw new BuildError('Capacitor’s sync failed.', tail(r))
  }
  if (settings?.prepare) {
    const node = findNode()
    if (!node) throw new BuildError('Node.js wasn’t found, so the debug build couldn’t be prepared.', '')
    o.onLine?.(`Pointing the debug build at your working copy (${settings.prepare})…`)
    const r = await runTool(node, [path.join(o.appDir, ...settings.prepare.split('/')), ...(o.deviceUrl ? [o.deviceUrl] : [])], {
      cwd: o.appDir,
      env: toolEnv({}, 'development'),
      onLine: (l) => o.onLine?.(l),
      signal: o.signal,
      timeoutMs: 2 * 60_000
    })
    if (r.cancelled) throw new Error('Stopped.')
    if (r.code !== 0) throw new BuildError('The preview settings’ prepare step failed.', tail(r))
  }
  const javaHome = findJavaHome()
  o.onLine?.('Gradle: building the debug app (assembleDebug)…')
  const r = await runTool(gradlew, debugGradleArgs(settings?.gradleArgs), {
    cwd: androidDir,
    env: toolEnv({ ...(javaHome ? { JAVA_HOME: javaHome } : {}) }),
    onLine: (l) => o.onLine?.(l),
    signal: o.signal,
    timeoutMs: 20 * 60_000,
    shell: isWindows
  })
  if (r.cancelled) throw new Error('Stopped.')
  if (r.code !== 0) throw new BuildError(r.timedOut ? 'The build took longer than 20 minutes.' : 'Gradle couldn’t build the debug app.', tail(r))
  const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug')
  let meta: ReturnType<typeof parseOutputMetadata> = null
  try {
    meta = parseOutputMetadata(fs.readFileSync(path.join(outDir, 'output-metadata.json'), 'utf8'))
  } catch {
    meta = null
  }
  const apk = path.join(outDir, meta?.outputFile ?? 'app-debug.apk')
  if (!fs.existsSync(apk)) throw new BuildError('The build finished, but there’s no debug APK where Gradle puts it.', outDir)
  if (!meta?.applicationId) throw new BuildError('The build finished, but App Studio couldn’t tell the debug app’s id.', outDir)
  return { apk, pkg: meta.applicationId, ...(meta.versionName ? { versionName: meta.versionName } : {}) }
}

export class BuildError extends Error {
  readonly detail: string
  constructor(message: string, detail: string) {
    super(message)
    this.detail = detail
  }
}

// ---- The released build ----

const RELEASE_PLACES = [
  'android/app/build/outputs/apk/release',
  'android/app/build/outputs/bundle/release',
  'android/app/release',
  'artifacts',
  'output',
  'release',
  'releases',
  'builds',
  'public/__downloads'
]

function filesIn(dir: string, depth: number): string[] {
  const out: string[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isFile() && /\.(apk|aab)$/i.test(e.name)) out.push(full)
    else if (e.isDirectory() && depth > 0 && !/^(node_modules|\.git|intermediates|tmp)$/i.test(e.name)) out.push(...filesIn(full, depth - 1))
  }
  return out
}

// Every release APK or app bundle in the usual places (newest first), with its version.
export async function findReleaseBuilds(t: AndroidTools | null, appDir: string, settings: AndroidPreviewSettings | null): Promise<{ candidates: ReleaseCandidate[]; looked: string[]; explicit?: string }> {
  const looked: string[] = []
  const files = new Set<string>()
  const explicit = settings?.release?.apk ? path.join(appDir, ...settings.release.apk.split('/')) : undefined
  if (explicit) {
    looked.push(settings!.release!.apk!)
    if (fs.existsSync(explicit)) files.add(explicit)
  }
  for (const rel of RELEASE_PLACES) {
    looked.push(`${rel}/`)
    for (const f of filesIn(path.join(appDir, ...rel.split('/')), 3)) if (!/debug|unsigned|androidTest|-test\b/i.test(path.basename(f))) files.add(f)
  }
  const candidates: ReleaseCandidate[] = []
  for (const file of files) {
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      continue
    }
    const kind = /\.aab$/i.test(file) ? 'aab' : 'apk'
    const c: ReleaseCandidate = { file, kind, mtimeMs: st.mtimeMs, from: path.relative(appDir, path.dirname(file)).split(path.sep).join('/') || '.' }
    try {
      const meta = parseOutputMetadata(fs.readFileSync(path.join(path.dirname(file), 'output-metadata.json'), 'utf8'))
      if (meta && (!meta.outputFile || meta.outputFile === path.basename(file))) {
        c.applicationId = meta.applicationId
        if (meta.versionCode !== undefined) c.versionCode = meta.versionCode
        if (meta.versionName) c.versionName = meta.versionName
      }
    } catch {
      // no metadata beside it
    }
    if (kind === 'apk' && c.versionCode === undefined && t?.aapt2) {
      const r = await runTool(t.aapt2, ['dump', 'badging', file], { cwd: appDir, timeoutMs: 20_000 }).catch(() => null)
      const m = r && /package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/.exec(r.output)
      if (m) {
        c.applicationId = m[1]
        c.versionCode = Number(m[2])
        c.versionName = m[3]
      }
    }
    candidates.push(c)
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { candidates, looked, ...(explicit ? { explicit } : {}) }
}

// An app bundle can't be installed as it is: bundletool makes one universal APK
// (signed with this computer's debug key). Only when bundletool is on the computer.
export function findBundletool(env: NodeJS.ProcessEnv = process.env): string | null {
  const places = [env.BUNDLETOOL_JAR, env.BUNDLETOOL, ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Android', 'bundletool.jar')] : []), path.join(os.homedir(), '.android', 'bundletool.jar')]
  for (const p of places) if (p && /\.jar$/i.test(p) && fs.existsSync(p)) return p
  for (const dir of (env.PATH ?? '').split(path.delimiter))
    try {
      const jar = fs.readdirSync(dir).find((f) => /^bundletool.*\.jar$/i.test(f))
      if (jar) return path.join(dir, jar)
    } catch {
      // not a folder
    }
  return null
}

export async function apkFromBundle(t: AndroidTools, aab: string, onLine?: (l: string) => void): Promise<string> {
  const jar = findBundletool()
  const javaHome = findJavaHome()
  if (!jar || !javaHome) throw new BuildError('The release is an app bundle (.aab), and bundletool isn’t on this computer to turn it into an app the phone can install.', 'Put bundletool.jar in %LOCALAPPDATA%\\Android (from github.com/google/bundletool/releases), or build a release APK too.')
  const out = path.join(t.home, 'bundles', `${path.basename(aab, '.aab')}-${fs.statSync(aab).mtimeMs.toFixed(0)}`)
  const apk = path.join(out, 'universal.apk')
  if (fs.existsSync(apk)) return apk
  fs.mkdirSync(out, { recursive: true })
  onLine?.('Turning the app bundle into an installable app (bundletool)…')
  const apks = path.join(out, 'app.apks')
  const r = await runTool(path.join(javaHome, 'bin', exe('java')), ['-jar', jar, 'build-apks', `--bundle=${aab}`, `--output=${apks}`, '--mode=universal', '--overwrite'], { cwd: out, timeoutMs: 5 * 60_000 })
  if (r.code !== 0) throw new BuildError('bundletool couldn’t turn the app bundle into an app.', r.output.trim().split(/\r?\n/).slice(-10).join('\n'))
  const x = await runTool('tar', ['-xf', apks, '-C', out, 'universal.apk'], { cwd: out, timeoutMs: 60_000 })
  if (x.code !== 0 || !fs.existsSync(apk)) throw new BuildError('Couldn’t unpack the app made from the bundle.', x.output)
  return apk
}

// ---- Knowing when a rebuild or reinstall is needed ----

// What the debug build is made from (not the web code: the debug build opens the
// working copy's dev server, so web changes show without a rebuild; nor the
// assets Capacitor's sync writes).
export function debugBuildInputs(appDir: string, extra: string): string {
  const parts: string[] = [extra]
  const add = (file: string) => {
    try {
      const st = fs.statSync(file)
      parts.push(`${path.relative(appDir, file)}:${st.size}:${Math.round(st.mtimeMs)}`)
    } catch {
      // not there
    }
  }
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth > 0 && !/^(build|\.gradle|\.cxx|\.idea|intermediates|generated|public|assets)$/i.test(e.name)) walk(full, depth - 1)
      } else add(full)
    }
  }
  for (const f of ['package.json', 'capacitor.config.ts', 'capacitor.config.json', 'capacitor.config.js']) add(path.join(appDir, f))
  for (const f of ['build.gradle', 'settings.gradle', 'variables.gradle', 'gradle.properties', 'capacitor.settings.gradle']) add(path.join(appDir, 'android', f))
  for (const f of ['build.gradle', 'capacitor.build.gradle', 'google-services.json']) add(path.join(appDir, 'android', 'app', f))
  walk(path.join(appDir, 'android', 'app', 'src'), 8)
  return parts.sort().join('\n')
}

interface Kept {
  builds: Record<string, { inputs: string; apk: string; pkg: string; versionName?: string; at: number }>
  installs: Record<string, { pkg: string; apk: string; size: number; mtimeMs: number }>
}

function keptFile(t: AndroidTools): string {
  return path.join(t.home, 'kept.json')
}

export function readKept(t: AndroidTools): Kept {
  try {
    const k = JSON.parse(fs.readFileSync(keptFile(t), 'utf8'))
    return { builds: k?.builds ?? {}, installs: k?.installs ?? {} }
  } catch {
    return { builds: {}, installs: {} }
  }
}

export function writeKept(t: AndroidTools, change: (k: Kept) => void): void {
  const k = readKept(t)
  change(k)
  fs.mkdirSync(t.home, { recursive: true })
  const temp = `${keptFile(t)}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(k, null, 1))
  fs.renameSync(temp, keptFile(t))
}

// The same APK file is on this phone already (and the app is still there).
export async function alreadyInstalled(t: AndroidTools, p: RunningPhone, apk: string, pkg: string): Promise<boolean> {
  const k = readKept(t).installs[p.avd]
  if (!k || k.pkg !== pkg || k.apk !== apk) return false
  try {
    const st = fs.statSync(apk)
    if (st.size !== k.size || Math.round(st.mtimeMs) !== k.mtimeMs) return false
  } catch {
    return false
  }
  const where = await shell(t, p.serial, `pm path ${pkg}`, 20_000).catch(() => '')
  return /package:/.test(where)
}

export function noteInstalled(t: AndroidTools, p: RunningPhone, apk: string, pkg: string): void {
  try {
    const st = fs.statSync(apk)
    writeKept(t, (k) => {
      k.installs[p.avd] = { pkg, apk, size: st.size, mtimeMs: Math.round(st.mtimeMs) }
    })
  } catch {
    // not kept: installs again next time
  }
}

// Test devices: the phones, tablets and Meta Quest headsets plugged into this
// computer over USB, added to Evani.App from the sidebar's Devices section, each
// with a planner (who has it, who's waiting, recent turns). The rules are in
// deviceLeaseCore.ts and deviceDeskCore.ts; this file gives them the real
// things: adb (read only), the data folder and each project's message queue.
//
// Only reading from devices: `adb devices -l`, one line of getprop and the
// feature list for the model and what kind of device it is, and for a Meta
// Quest its awake state and battery. adb is re-read when the window's Devices
// section is open (it asks every few seconds while it's open) or a tool asks;
// nothing polls otherwise. No model calls.
//
// A Meta Quest is only ever acted on when a project that holds it asks
// (headset_preview): the preview link, the page in Meta Quest Browser and the
// headset's own screenshot, through questRunner.mjs (questCore.ts).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app, ipcMain, safeStorage, type WebContents } from 'electron'
import type { DetectedDevice, DevicesView, QuestCheck, QuestUsb } from '../shared/devices'
import { findAndroidHome } from './appStudioBuild'
import questRunnerPath from './questRunner.mjs?modulePath'
import { devtoolsForwardPorts, plainPicture, portAnswers, runQuest, type QuestRequest, type QuestResult } from './questCore'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import { getState } from './store'
import { queue } from './queueControl'
import { createDeviceDesk } from './deviceDeskCore'
import { kindFromProps, parseAdbDevices, parseProps, parseRegistry, PROPS_COMMAND, QUEST_USB_COMMAND, questUsbFrom, registryFile, registryText, type DeviceProps, type DeviceRegistry } from './deviceDetectCore'
import { setDeviceDesk } from './devicesTool'
import type { DeviceNotice } from './deviceLeaseCore'
import { deviceNoticed } from './deviceQueueHook'
import { syncDeviceNeeds } from './attentionSpots'
import { askInChat } from './chat'
import { createPinStore, pinFile, pinPatterns, readLockState, readLockType, sleepScreen, unlockWithPin, wakeScreen, type AdbRunner, type PinStore } from './devicePinCore'
import { setRedactionSecrets } from './secretRedact'

const isWindows = process.platform === 'win32'
const headless = process.env.VIBEDECK_HEADLESS === '1'
let ui: WebContents | null = null

// ---- adb (read only) ----

function adbPath(): string {
  const sdk = findAndroidHome()
  const inSdk = sdk ? path.join(sdk, 'platform-tools', isWindows ? 'adb.exe' : 'adb') : ''
  return inSdk && fs.existsSync(inSdk) ? inSdk : 'adb' // else from PATH
}

// `input` goes to adb's standard input (the unlock PIN goes only this way, never in `args`, so no
// process list or log sees it). Nothing here logs a command line.
function run(file: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
    if (input !== undefined) {
      child.stdin?.on('error', () => {}) // it ended first: its exit says so
      child.stdin?.end(input)
    }
  })
}

// adb for the unlock (devicePinCore.ts). Test copies never reach a real device: a stand-in answers.
const adbRunner: AdbRunner = (args, input) => run(adbPath(), args, input)

// Model, maker and what kind of device it is don't change: asked once per serial.
const props = new Map<string, DeviceProps>()

// ---- Meta Quest (questCore.ts): Evani.App's adapter around the vendored quest-dev code, in a hidden process of its own ----

// Test copies only: a stand-in adb script (tests/fixtures/fake-quest-adb.mjs) the adapter talks to instead of adb.
const fakeQuestAdb = headless ? process.env.VIBEDECK_FAKE_QUEST_ADB || '' : ''
// Evani.App's own Node runs things (Electron's binary needs ELECTRON_RUN_AS_NODE to act as Node).
const nodeEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) })

function quest(request: QuestRequest): Promise<QuestResult> {
  return runQuest({ node: process.execPath, runner: questRunnerPath, adb: fakeQuestAdb || adbPath(), env: nodeEnv() }, request)
}

// adb for the headset's link (the stand-in script in test copies).
function questAdb(args: string[]): Promise<string> {
  if (!fakeQuestAdb) return run(adbPath(), args)
  return new Promise((resolve, reject) => execFile(process.execPath, [fakeQuestAdb, ...args], { timeout: 15_000, windowsHide: true, env: nodeEnv() }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))))
}

// Awake and battery change slowly: read at most this often per headset while the Devices section is open.
const QUEST_STATUS_MS = 20_000
const questStatus = new Map<string, { at: number; awake: boolean | null; battery?: number; charging?: boolean }>()
async function readQuestStatus(serial: string): Promise<{ awake: boolean | null; battery?: number; charging?: boolean }> {
  const last = questStatus.get(serial)
  if (last && Date.now() - last.at < QUEST_STATUS_MS) return last
  const r = await quest({ action: 'status', serial })
  const level = r.battery?.level
  const now = { at: Date.now(), awake: r.awake ?? null, ...(typeof level === 'number' && Number.isFinite(level) ? { battery: level, charging: r.battery?.state !== 'not charging' } : {}) }
  questStatus.set(serial, now)
  return now
}

// The fallback picture, taken the plain way (questCore.ts plainPicture: it can be black or show both eyes on a Quest).
function plainShot(serial: string, dir: string): Promise<{ file: string } | null> {
  const [file, first] = fakeQuestAdb ? [process.execPath, [fakeQuestAdb]] : [adbPath(), []]
  return plainPicture({ file, first, serial, dir, env: nodeEnv() })
}

// Takes the preview link away: each reverse Evani.App made, and the browser's debugging link.
async function unlinkQuest(serial: string, ports: number[]): Promise<void> {
  for (const port of ports) await questAdb(['-s', serial, 'reverse', '--remove', `tcp:${port}`]).catch(() => '')
  const forwards = await questAdb(['forward', '--list']).catch(() => '')
  for (const port of devtoolsForwardPorts(forwards, serial)) await questAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => '')
}

// "Try again" in the set-up guide: does Windows itself see a headset on a cable? Read only (the
// plug-and-play list), hidden, and only when the user presses the button.
function questUsb(): Promise<QuestUsb> {
  if (headless) return Promise.resolve(((process.env.VIBEDECK_FAKE_QUEST_USB as QuestUsb) || 'unknown') as QuestUsb)
  if (!isWindows) return Promise.resolve('unknown')
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', QUEST_USB_COMMAND], { timeout: 15_000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) =>
      resolve(err ? 'unknown' : questUsbFrom(String(stdout)))
    )
  })
}

async function detectReal(): Promise<{ adb: DevicesView['adb']; detail?: string; found: DetectedDevice[] }> {
  const file = adbPath()
  let text: string
  try {
    text = await run(file, ['devices', '-l'])
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { adb: 'missing', detail: 'adb (Android platform tools) isn’t installed on this computer.', found: [] }
    return { adb: 'error', detail: String(e?.message ?? e).split(/\r?\n/)[0], found: [] }
  }
  const found: DetectedDevice[] = []
  for (const line of parseAdbDevices(text)) {
    if (/^emulator-\d+$/.test(line.serial)) continue
    const ready = line.state === 'device'
    let p = props.get(line.serial)
    if (!p && ready) {
      try {
        p = parseProps(await run(file, ['-s', line.serial, 'shell', PROPS_COMMAND]))
        props.set(line.serial, p)
      } catch {
        // asked again next time
      }
    }
    const kind = p ? kindFromProps(p) : 'phone'
    // A Meta Quest that's ready also says whether it's awake and how full its battery is (read only).
    // (Never from a test copy: a real headset that happens to be plugged in is left alone.)
    const status = kind === 'quest' && ready && !headless ? await readQuestStatus(line.serial).catch(() => null) : null
    found.push({
      serial: line.serial,
      model: p?.model || line.model || 'Android device',
      manufacturer: p?.manufacturer ?? '',
      kind,
      ready,
      state: line.state,
      ...(status ? { awake: status.awake, ...(status.battery !== undefined ? { battery: status.battery, charging: status.charging } : {}) } : {})
    })
  }
  return { adb: 'ok', found }
}

// Test copies only (VIBEDECK_HEADLESS=1): stand-in devices, so no real device or adb is touched.
function detectFake(): { adb: DevicesView['adb']; found: DetectedDevice[] } | null {
  const raw = process.env.VIBEDECK_FAKE_DEVICES
  if (!headless || raw === undefined) return null
  try {
    const list = JSON.parse(raw)
    return { adb: 'ok', found: Array.isArray(list) ? list : [] }
  } catch {
    return { adb: 'ok', found: [] }
  }
}

// ---- Saving ----

const file = () => registryFile(app.getPath('userData'))

function load(): DeviceRegistry {
  try {
    return parseRegistry(fs.readFileSync(file(), 'utf8'))
  } catch {
    return { devices: [], leases: {} }
  }
}

function save(r: DeviceRegistry): void {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(`${file()}.tmp`, registryText(r), 'utf8')
    fs.renameSync(`${file()}.tmp`, file())
  } catch (e) {
    console.error('[devices] could not save', e)
  }
}

// ---- Unlock PINs (encrypted, this computer only: devicePinCore.ts) ----

let pinStore: PinStore | null = null
function pins(): PinStore {
  if (!pinStore) {
    pinStore = createPinStore({
      file: pinFile(app.getPath('userData')),
      canEncrypt: () => safeStorage.isEncryptionAvailable(),
      encrypt: (t) => safeStorage.encryptString(t),
      decrypt: (b) => safeStorage.decryptString(b),
      // Each PIN's typed form (and a long PIN itself) is masked wherever Evani.App shows text.
      onChange: (list) => {
        try {
          setRedactionSecrets(list.flatMap(pinPatterns), 'device-pins')
        } catch {
          // masks are best effort; the PIN still never leaves this process
        }
      }
    })
  }
  return pinStore
}
// The masks from the start (safeStorage needs the app to be ready).
void app.whenReady().then(() => {
  try {
    pins().serials()
  } catch {
    // read again on first use
  }
})

// Test copies only: a scripted stand-in for adb (no real device is touched).
const unlockInTest: { serial: string }[] = []
async function unlock(serial: string, deviceName: string, pin: string | null) {
  if (headless) {
    unlockInTest.push({ serial })
    return { ok: true, text: `Unlocked: ${deviceName} is unlocked.` }
  }
  return unlockWithPin({ serial, deviceName, pin, adb: adbRunner })
}

// Before a screen step (deviceDeskCore.ts ensureReady): read only, then wake or sleep the screen.
// Test copies never reach a real device: they always read "awake and unlocked" and send nothing.
const lockState = (serial: string) => (headless ? Promise.resolve({ awake: true, lock: 'unlocked' as const, focus: null }) : readLockState(adbRunner, serial))
const lockType = (serial: string) => (headless ? Promise.resolve('unknown' as const) : readLockType(adbRunner, serial))
const wake = (serial: string) => (headless ? Promise.resolve() : wakeScreen(adbRunner, serial))
const sleep = (serial: string) => (headless ? Promise.resolve() : sleepScreen(adbRunner, serial))

// ---- Telling projects ----

const sentInTest: DeviceNotice[] = []

function notify(n: DeviceNotice): void {
  // Stage 5 S4: a helper waiting in this device's queue stops waiting when its project gets it (deviceQueueHook.ts).
  deviceNoticed(n)
  // Test copies never start a real session: the message is only noted.
  if (headless) {
    sentInTest.push(n)
    return
  }
  queue.send(n.projectId, `Evani.App (test devices): ${n.text}`, [], 'queue', { as: { auto: true } })
}

// Test copies: cards are only noted, and the script answers them (scripts/devices-ui-check.mjs).
const askedInTest: { projectId: string; question: string; detail: string }[] = []
let testAnswer: boolean | 'wait' = true
function askInTest(projectId: string, question: string, detail: string): Promise<boolean> {
  askedInTest.push({ projectId, question, detail })
  return Promise.resolve(testAnswer === 'wait' ? false : testAnswer)
}

const nameOf = (projectId: string) => getState().projects.find((p) => p.id === projectId)?.name ?? 'A removed project'

// A project's headset pictures go in its own folder (.evani/shots/headset).
function headsetShotDir(projectId: string): string | null {
  const root = getState().projects.find((p) => p.id === projectId)?.path
  return root ? path.join(root, '.evani', 'shots', 'headset') : null
}

// Test copies with no stand-in adb: scripted answers from the stand-in device itself (VIBEDECK_FAKE_DEVICES),
// so nothing is started and no device is touched. What was asked is noted for scripts/devices-ui-check.mjs.
const questInTest: { action: string; serial: string; url?: string; port?: number; ports?: number[] }[] = []
function fakeQuest(action: 'open' | 'capture', serial: string, url?: string, port?: number): QuestResult {
  questInTest.push({ action, serial, ...(url ? { url } : {}), ...(port ? { port } : {}) })
  const dev = detectFake()?.found.find((f) => f.serial === serial)
  if (dev?.awake === false) return { ok: false, step: 'asleep', awake: false, battery: null }
  if (action === 'capture') return { ok: false, step: 'no-picture' }
  return { ok: true, step: 'opened', awake: true, battery: null, port, launched: true, page: { found: true, loaded: true, title: 'Stand-in page', secure: true, vr: true, checked: true } }
}
const scripted = headless && !fakeQuestAdb

let desk: ReturnType<typeof createDeviceDesk> | null = null
function getDesk() {
  if (!desk) {
    desk = createDeviceDesk({
      load,
      save,
      detect: async () => detectFake() ?? detectReal(),
      nameOf,
      notify,
      now: () => Date.now(),
      onChange: (view) => {
        if (ui && !ui.isDestroyed()) ui.send('devices:update', view)
      },
      // "Needs you" cards: a phone to trust, unplugged, or a project that has waited a while (attentionSpots.ts).
      onNeeds: (needs) => syncDeviceNeeds(needs, (serial) => getDesk().userRelease(serial)),
      later: (ms, fn) => void setTimeout(fn, ms).unref?.(),
      // The Allow card in the asking project's chat. Test copies have no Claude sessions: an answer comes from the test handle.
      ask: (projectId, question, detail) => (headless ? askInTest(projectId, question, detail) : askInChat(projectId, question, detail, 'request_device')),
      pins: {
        has: (serial) => pins().has(serial),
        get: (serial) => pins().get(serial),
        set: (serial, pin) => pins().set(serial, pin),
        clear: (serial) => pins().clear(serial)
      },
      unlock,
      lockState,
      lockType,
      wake,
      sleep,
      wait: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      deadline: (ms) => new Promise<void>((r) => setTimeout(r, ms).unref?.()),
      // Meta Quest: Evani.App's adapter around the vendored quest-dev code (questRunner.mjs). Test copies
      // never reach a real headset: scripted answers, or a stand-in adb.
      quest: {
        open: (serial, url, port) => (scripted ? Promise.resolve(fakeQuest('open', serial, url, port)) : quest({ action: 'open', serial, url, port })),
        capture: (serial, dir) => (scripted ? Promise.resolve(fakeQuest('capture', serial)) : quest({ action: 'capture', serial, dir })),
        plainShot: (serial, dir) => (scripted ? Promise.resolve(null) : plainShot(serial, dir)),
        unlink: async (serial, ports) => {
          if (scripted) return void questInTest.push({ action: 'unlink', serial, ports })
          questStatus.delete(serial)
          await unlinkQuest(serial, ports)
        },
        portAnswers: (port) => (scripted ? Promise.resolve(true) : portAnswers(port)),
        shotDir: headsetShotDir
      }
    })
  }
  return desk
}

setDeviceDesk({
  toolList: (projectId) => getDesk().toolList(projectId),
  toolRequest: (projectId, args) => getDesk().toolRequest(projectId, args),
  toolRelease: (projectId, args) => getDesk().toolRelease(projectId, args),
  toolUnlock: (projectId, args) => getDesk().toolUnlock(projectId, args),
  toolHeadset: (projectId, args) => getDesk().toolHeadset(projectId, args),
  adbGuard: (projectId, toolName, toolInput) => getDesk().adbGuard(projectId, toolName, toolInput)
})

// ---- The window's requests ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(event, ...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

// The list as last seen (the window then asks to re-read adb while its section is open).
handle('devices:list', (event) => {
  ui = event.sender
  return getDesk().view()
})
handle('devices:refresh', (event) => {
  ui = event.sender
  return getDesk().refresh()
})
handle('devices:add', (_event, serial: string, name?: string) => getDesk().add(serial, name))
handle('devices:release', (_event, serial: string) => getDesk().userRelease(serial))
handle('devices:setPermission', (_event, serial: string, mode: string) => getDesk().setPermission(serial, mode))
handle('devices:resetApprovals', (_event, serial: string) => getDesk().resetApprovals(serial))
handle('devices:removeRequest', (_event, serial: string, projectId: string) => getDesk().userRemove(serial, projectId))
// The unlock PIN: in from the window's dialog, never sent back (the view only says whether one is saved).
handle('devices:setPin', (_event, serial: string, pin: string) => getDesk().setPin(serial, pin))
handle('devices:clearPin', (_event, serial: string) => getDesk().clearPin(serial))
// The Meta Quest set-up guide's "Try again": what's plugged in now, and whether Windows sees a headset at all.
handle('devices:questCheck', async (event): Promise<QuestCheck> => {
  ui = event.sender
  const [usb, view] = await Promise.all([questUsb(), getDesk().refresh()])
  return { usb, view }
})

// ---- Test copies only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/devices-ui-check.mjs ----
// It drives the real tools for a project, as an agent would, and reads what projects were told.
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckDevicesTest = {
    request: (projectId: string, device: string, plan: string) => getDesk().toolRequest(projectId, { device, plan }),
    release: (projectId: string, device: string, note?: string) => getDesk().toolRelease(projectId, { device, note }),
    list: (projectId: string) => getDesk().toolList(projectId),
    unlock: (projectId: string, device: string) => getDesk().toolUnlock(projectId, { device }),
    headset: (projectId: string, action: string, device: string, url?: string) => getDesk().toolHeadset(projectId, { action, device, url }),
    questAsked: () => questInTest.slice(),
    unlocked: () => unlockInTest.slice(),
    notices: () => sentInTest.slice(),
    asked: () => askedInTest.slice(),
    answer: (ok: boolean) => void (testAnswer = ok),
    // Read what's plugged in now (the fake devices), as the Devices section does when it's open.
    refresh: () => getDesk().refresh()
  }
}

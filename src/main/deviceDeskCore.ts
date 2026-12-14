// The device desk: the added devices, their planners, what's plugged in, and
// the three tools agents use (list_devices, request_device, release_device).
// Wires the pure rules (deviceLeaseCore.ts) to saving, detecting and telling
// projects, through dependencies passed in; src/main/devices.ts gives it the
// real ones (adb, the data folder, each project's message queue).
// No Electron: tests/devices.test.mjs drives it, and the tools through a real
// MCP server, in Node.

import { z } from 'zod'
import { asDevicePermission, deviceKindWords, QUEST_ASLEEP, QUEST_LABEL, questLink, type DetectedDevice, type DevicePermission, type DevicesView, type QuestLink, type RegisteredDevice } from '../shared/devices'
import { captureText, openText, previewTarget, type QuestResult } from './questCore'
import { approvedAfterAllow, askQuestion, declinedText, decideDeviceAccess } from './deviceAskCore'
import { friendlyName, isUsableSerial, newlyFound, type DeviceRegistry } from './deviceDetectCore'
import { DEVICE_QUEUE_MS, deviceNeeds, type DeviceNeed } from './attentionSpotsCore'
import {
  deviceView,
  devicesText,
  emptyLease,
  findDevice,
  releaseDevice,
  releaseText,
  removeRequest,
  requestDevice,
  requestText,
  type DeviceNotice,
  type LeaseContext
} from './deviceLeaseCore'
import { withoutPin, stillLockedText, type DeviceLockInfo, type LockType, type PinStore, type UnlockOutcome } from './devicePinCore'
import { adbSteps, LOCKED_MARK, type AdbStepKind } from './deviceAdbGuardCore'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export const DEVICE_TOOL_NAMES = { list: 'list_devices', request: 'request_device', release: 'release_device', unlock: 'unlock_device', headset: 'headset_preview' } as const
export const DEVICE_TOOL_FULL_NAMES = Object.values(DEVICE_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

export const LIST_DEVICES_DESCRIPTION =
  "List the test devices (phones, tablets and Meta Quest headsets plugged into this computer) added to Evani.App: whether each is connected, who is using it and with what plan, and who is waiting. Devices are shared between projects: before you use one for anything (adb, installing, testing), your project must hold it (request_device)."

// A project's preview on a Meta Quest headset (questCore.ts). One definition of its words and its
// input, for Claude's tool (devicesTool.ts) and Codex's (deviceMcpHttpCore.ts).
export const HEADSET_PREVIEW_DESCRIPTION =
  'Test this project’s preview on a Meta Quest headset your project holds (request_device first). ' +
  'action "open": opens url, the preview’s own address on this computer (http://localhost:PORT/…), in Meta Quest Browser. Evani.App links the headset’s localhost to this computer’s over the cable, then says whether the page loaded on the headset and whether VR is available on it. ' +
  'A page can’t start VR by itself: the user puts the headset on and presses “Enter VR”. Tell them so, and never report that VR started or worked unless they say so. ' +
  'action "capture": a picture of what the headset shows, from its own screenshot, saved in the project (use this instead of adb screencap, which can come out black on a Quest). ' +
  'action "close": takes the link away again (release_device does that too). ' +
  'A headset sleeps when nobody wears it. “The headset may be asleep: put it on” means ask the user to put it on; it is not an app fault, and Evani.App never wakes a headset itself.'
export const HEADSET_ARG_WORDS = {
  action: '"open": open url on the headset. "capture": a picture of what it shows. "close": remove the link to this computer.',
  device: 'Which headset: its name as list_devices shows it, or "quest" when there is only one',
  url: 'For "open": the preview’s address on this computer, e.g. http://localhost:5173/ (localhost only; never a network address)'
} as const
export const HEADSET_ACTIONS = ['open', 'capture', 'close'] as const
export const REQUEST_DEVICE_DESCRIPTION =
  'Ask to use a test device. Give a plan in plain words: the work you will do on it, e.g. "Install the new build and run the sign-in test on the phone". ' +
  "If it's free it's yours straight away; if not you join the queue and are told when it's yours. Don't touch the device until it's yours. " +
  "There's no time limit: keep it until that work is done, then release it with release_device. Asking again while you wait just updates your plan. " +
  'If your project already holds it for this work (your orchestrator or another worker checked it out), use it under that check-out instead of asking again. ' +
  'Before your adb screenshots and screen steps on it, Evani.App wakes and unlocks it itself; a step refused with "[DEVICE LOCKED / SCREEN OFF]" means the device is locked or asleep, not that the app failed or showed a black screen.'
export const RELEASE_DEVICE_DESCRIPTION =
  "Give a test device back when the work you asked for is done (or you no longer need it), so the next project can have it; its screen goes to sleep so it locks again. Optionally say what happened in a short note. If your project was only waiting for it, this withdraws your request."

export const UNLOCK_DEVICE_DESCRIPTION =
  "Unlock a test device's lock screen with the PIN the user saved for it (they right-click the device in the sidebar's Devices section › Set PIN…). " +
  'Your project must hold the device first (request_device). The first time in each project the user gets one Allow card. ' +
  'Evani.App types the PIN on the device itself: you never see it, so never ask the user for a PIN or type one yourself. ' +
  'Works on Android phones and tablets with a PIN or password lock; a pattern, fingerprint- or face-only lock can’t be unlocked this way. ' +
  'Returns "Unlocked" or, in plain words, what stopped it. After "Still locked", don’t call it again: ask the user. ' +
  'You rarely need it: before your own adb screenshots and screen steps (screencap, input, am start) on a device you hold, Evani.App wakes and unlocks it by itself. ' +
  'A step refused with "[DEVICE LOCKED / SCREEN OFF]" means the device is locked or asleep, not that the app failed or showed a black screen.'

export const listDevicesShape = {}
export const unlockDeviceShape = {
  device: z.string().min(1).max(200).describe('Which device: its name as list_devices shows it, or "phone" / "tablet" when there is only one')
}

// Wrong tries in a row before unlocking stops until the user saves the PIN again (Android locks
// itself for a while after five, and some devices wipe after more).
export const MAX_WRONG_PIN_TRIES = 2
// After a wrong try, no new try for this long (a second agent call right after can't stack tries).
export const PIN_COOLDOWN_MS = 2 * 60_000
// How long a step waits for the user's one-time Allow card to unlock with the PIN in a project.
export const UNLOCK_CARD_WAIT_MS = 10 * 60_000
// A device seen awake and unlocked this recently needs no new look before a screen step
// (a screenshot always gets a fresh look).
export const READY_FRESH_MS = 2500

export const unlockAskQuestion = (deviceName: string, projectName: string): string => `Let the AI unlock ${deviceName} with your saved PIN in ${projectName}?`
export const UNLOCK_ASK_DETAIL =
  'Evani.App types the PIN on the device itself; the AI never sees it. You’re asked once for this project; clearing the PIN asks again.'
export const requestDeviceShape = {
  device: z.string().min(1).max(200).describe('Which device: its name as list_devices shows it, or "phone" / "tablet" when there is only one'),
  plan: z.string().min(1).max(600).describe('The work you will do on it, in plain words. Required.')
}
export const releaseDeviceShape = {
  device: z.string().min(1).max(200).describe('Which device'),
  note: z.string().max(400).optional().describe('Optional: one line on what you did or found')
}
export const headsetPreviewShape = {
  action: z.enum(HEADSET_ACTIONS).describe(HEADSET_ARG_WORDS.action),
  device: z.string().min(1).max(200).describe(HEADSET_ARG_WORDS.device),
  url: z.string().min(1).max(2000).optional().describe(HEADSET_ARG_WORDS.url)
}

export interface DeskDeps {
  load: () => DeviceRegistry
  save: (r: DeviceRegistry) => void
  // What's plugged in now (adb devices -l). Throws when adb can't be run.
  detect: () => Promise<{ adb: DevicesView['adb']; detail?: string; found: DetectedDevice[] }>
  nameOf: (projectId: string) => string
  notify: (n: DeviceNotice) => void // a message to that project's orchestrator
  now: () => number
  onChange?: (view: DevicesView) => void
  // What needs the user now (a phone to trust, unplugged, a long wait): called whenever the view
  // changes or adb was read (src/main/attentionSpots.ts raises and settles the cards). It only
  // looks at what's already known; nothing is read from a device for it.
  onNeeds?: (needs: DeviceNeed[]) => void
  // One-shot timer (a request has waited long enough to ask the user): used once per queued request, never repeating.
  later?: (ms: number, fn: () => void) => void
  // An Allow/Decline card in the project's chat (the Allow-card pipeline). Unset: nothing to ask, so agents are let through.
  ask?: (projectId: string, question: string, detail: string) => Promise<boolean>
  // The saved unlock PINs (devicePinCore.ts, encrypted). Unset: no PINs, and unlock_device says so.
  pins?: Pick<PinStore, 'has' | 'get' | 'set' | 'clear'>
  // Unlocks the device with its PIN (devicePinCore.ts unlockWithPin over real adb). The PIN stays here.
  // null: no PIN saved, for a lock that needs none (a swipe); nothing is typed.
  unlock?: (serial: string, deviceName: string, pin: string | null) => Promise<UnlockOutcome>
  // Read only: the device's lock state and lock kind (devicePinCore.ts over adb). Unset: no checks
  // before screen steps.
  lockState?: (serial: string) => Promise<DeviceLockInfo>
  lockType?: (serial: string) => Promise<LockType>
  // Screen on (no typing), and screen off when a project gives the device back.
  wake?: (serial: string) => Promise<void>
  sleep?: (serial: string) => Promise<void>
  // A pause between steps on the device, and how long a step may wait for a card (both real timers in
  // devices.ts; the planner itself never runs on a clock).
  wait?: (ms: number) => Promise<void>
  deadline?: (ms: number) => Promise<void>
  // Meta Quest headsets (questCore.ts; devices.ts gives the real ones, through Evani.App's adapter
  // around the vendored quest-dev code). Unset: headset_preview says it isn't available. Nothing here
  // ever wakes a headset, types on it or changes its settings.
  quest?: {
    // adb reverse on the port, then the page in Meta Quest Browser, then "did it load, is VR available".
    open: (serial: string, url: string, port: number) => Promise<QuestResult>
    // A picture from the headset's own screenshot, into `dir`.
    capture: (serial: string, dir: string) => Promise<QuestResult>
    // The fallback: plain screencap (can be black or show both eyes).
    plainShot?: (serial: string, dir: string) => Promise<{ file: string } | null>
    // Takes the preview link away again (adb reverse --remove for each port, and the browser's debugging link).
    unlink: (serial: string, ports: number[]) => Promise<void>
    // Whether this computer answers on the port (the preview is running).
    portAnswers?: (port: number) => Promise<boolean>
    // Where a project's headset pictures go (inside the project); null: nowhere.
    shotDir?: (projectId: string) => string | null
  }
}

// Whether a step on a device may go ahead, and what to tell the agent.
export interface ReadyResult {
  ready: boolean
  text?: string // why not (ready: false)
  note?: string // a line for the agent (ready: true)
}

export interface AdbGuardResult {
  deny?: string
  note?: string
}

const kindWord = (dev: Pick<RegisteredDevice, 'kind'>) => (dev.kind === 'tablet' ? 'Tablet' : dev.kind === 'quest' ? 'Headset' : 'Phone')

// ---- Meta Quest: the words (a Quest has no lock screen; it sleeps when nobody wears it) ----

export const questUnlockText = (name: string): string =>
  `${name} is a ${QUEST_LABEL} headset: it has no lock screen, so there is nothing to unlock and nothing was sent to it. If it isn’t responding, ${QUEST_ASLEEP} (ask the user).`

export const questScreenshotNote = (name: string): string =>
  `${name} is a ${QUEST_LABEL} headset: adb screencap can come out black or show both eyes side by side there. A black picture means ${QUEST_ASLEEP}; it is not a locked device and not an app fault. For a reliable picture use headset_preview with action "capture".`

export const questAsleepNote = (name: string): string => `${name} looks asleep, so this step may do nothing: ${QUEST_ASLEEP} (ask the user). Evani.App sent nothing to wake it.`

export function questNotConnectedText(name: string, link: QuestLink): string {
  if (link === 'waiting') return `${name} is plugged in but waiting for the user: it shows a question inside the headset. Ask the user to put it on, tick “Always allow from this computer” and choose Allow, then try again.`
  if (link === 'offline') return `${name} is plugged in but not answering. Ask the user to unplug its cable and plug it in again, then try again.`
  return `${name} isn’t connected to this computer. Ask the user to switch it on and plug it in with its cable, then try again.`
}

const HOW_TO_ADD_PIN = (name: string) =>
  `Add its PIN: ask the user to right-click ${name} in the sidebar’s Devices section and choose Set PIN… (Evani.App keeps it encrypted on this computer and types it itself; the AI never sees it, so never ask for it in chat).`

export const noPinText = (dev: Pick<RegisteredDevice, 'kind' | 'name'>, locked: boolean): string =>
  locked
    ? `${kindWord(dev)} locked: ${dev.name} is locked and has no saved PIN, so Evani.App didn’t try to unlock it. ${HOW_TO_ADD_PIN(dev.name)} Then run the step again.`
    : `No PIN saved for ${dev.name}, so Evani.App didn’t try to unlock it. ${HOW_TO_ADD_PIN(dev.name)}`

// A step refused because the device is locked or asleep: marked, so it's never read as a black app screen.
export function lockedStepText(dev: Pick<RegisteredDevice, 'name'>, purpose: AdbStepKind, state: 'locked' | 'screen-off', why: string): string {
  const what = state === 'locked' ? `${dev.name} is locked (its lock screen is showing)` : `${dev.name}’s screen is off`
  return purpose === 'screenshot'
    ? `${LOCKED_MARK} Screenshot not taken: ${what}. A picture now would only show the lock screen or a black screen, not the app, so this is not a black or blank app screen: don’t report it as an app fault. ${why}`
    : `${LOCKED_MARK} Step not run: ${what}, so it would only reach the lock screen. ${why}`
}

const unknownNote = (name: string): string =>
  `Evani.App couldn’t read whether ${name} is locked. If a screenshot comes out black or shows a lock screen, the device is locked or asleep (not an app fault): call unlock_device, or ask the user.`

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export function createDeviceDesk(d: DeskDeps) {
  let reg: DeviceRegistry = d.load()
  let found: DetectedDevice[] = []
  let adb: DevicesView['adb'] = 'unknown'
  let adbDetail: string | undefined
  let checkedAt = 0
  let detecting: Promise<void> | null = null

  const leaseOf = (serial: string) => reg.leases[serial] ?? emptyLease()
  const ctxFor = (dev: RegisteredDevice): LeaseContext => ({ device: dev.name, nameOf: d.nameOf })
  const viewOf = (dev: RegisteredDevice) => {
    const f = found.find((x) => x.serial === dev.serial)
    const base = deviceView(dev, leaseOf(dev.serial), !!f?.ready, d.nameOf, f && !f.ready ? f.state : undefined)
    // A connected Meta Quest also says whether it's awake and how full its battery is.
    const v =
      dev.kind === 'quest' && f?.ready
        ? { ...base, ...(f.awake !== undefined ? { awake: f.awake } : {}), ...(typeof f.battery === 'number' ? { battery: f.battery } : {}), ...(f.charging !== undefined ? { charging: f.charging } : {}) }
        : base
    if (dev.kind === 'quest') return v // no lock screen: never a PIN
    if (hasPin(dev.serial)) return { ...v, hasPin: true }
    // Found locked with no PIN to unlock it: the user gets one "add its PIN" card (attentionSpotsCore.ts).
    return needsPin.has(dev.serial) && v.holder ? { ...v, needsPin: true } : v
  }
  const needsPin = new Set<string>()
  function markNeedsPin(serial: string): void {
    if (needsPin.has(serial)) return
    needsPin.add(serial)
    d.onChange?.(view())
    evaluate()
  }
  const hasPin = (serial: string): boolean => {
    try {
      return !!d.pins?.has(serial)
    } catch {
      return false
    }
  }

  function view(): DevicesView {
    return { devices: reg.devices.map(viewOf), found: newlyFound(found, reg.devices).map((f) => ({ ...f, name: friendlyName(f.manufacturer, f.model, f.kind) })), adb, ...(adbDetail ? { adbDetail } : {}), checkedAt }
  }

  // Tell the "needs you" cards what needs the user right now.
  function evaluate(): void {
    if (!d.onNeeds) return
    try {
      d.onNeeds(deviceNeeds(view().devices, d.now(), { checked: checkedAt > 0 && adb === 'ok' }))
    } catch {
      // a card that can't be raised never stops the desk
    }
  }

  function changed(): void {
    d.save(reg)
    d.onChange?.(view())
    evaluate()
  }

  function sendAll(notices: DeviceNotice[]): void {
    for (const n of notices) {
      try {
        d.notify(n)
      } catch {
        // a project that's gone: the planner still moves on
      }
    }
  }

  // Re-read what's plugged in (one at a time; a second ask waits for the first).
  function refresh(): Promise<DevicesView> {
    if (!detecting) {
      detecting = (async () => {
        try {
          const r = await d.detect()
          const before = JSON.stringify([found, adb, adbDetail])
          found = r.found.filter((f) => isUsableSerial(f.serial))
          adb = r.adb
          adbDetail = r.detail
          checkedAt = d.now()
          if (JSON.stringify([found, adb, adbDetail]) !== before) d.onChange?.(view())
          evaluate()
        } catch (e) {
          adb = 'error'
          adbDetail = e instanceof Error ? e.message : String(e)
          checkedAt = d.now()
          d.onChange?.(view())
        } finally {
          detecting = null
        }
      })()
    }
    return detecting.then(view)
  }

  // ---- The user's buttons ----

  function add(serial: string, name?: string): DevicesView {
    const s = String(serial ?? '')
    if (!isUsableSerial(s)) throw new Error('That device can’t be added.')
    if (reg.devices.some((x) => x.serial === s)) return view()
    const f = found.find((x) => x.serial === s)
    if (!f) throw new Error('That device isn’t plugged in any more. Plug it in and try again.')
    const nm = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || friendlyName(f.manufacturer, f.model, f.kind)
    reg = { ...reg, devices: [...reg.devices, { serial: s, name: nm, kind: f.kind, model: f.model, addedAt: d.now() }] }
    changed()
    return view()
  }

  function deviceBySerial(serial: string): RegisteredDevice {
    const dev = reg.devices.find((x) => x.serial === String(serial ?? ''))
    if (!dev) throw new Error('That device isn’t added to Evani.App.')
    return dev
  }

  // Release (the user's override on the holder).
  function userRelease(serial: string): DevicesView {
    const dev = deviceBySerial(serial)
    const holder = leaseOf(dev.serial).holder
    if (!holder) return view()
    const step = releaseDevice(leaseOf(dev.serial), holder.projectId, '', d.now(), ctxFor(dev), true)
    reg = { ...reg, leases: { ...reg.leases, [dev.serial]: step.lease } }
    needsPin.delete(dev.serial)
    changed()
    sendAll(step.notices)
    void givenBack(dev)
    return view()
  }

  // What Evani.App does to a device once it's given back: a phone or tablet's screen goes to sleep; a
  // Meta Quest is never sent a key press, its preview link is taken away instead.
  async function givenBack(dev: RegisteredDevice): Promise<'slept' | 'unlinked' | null> {
    if (dev.kind === 'quest') return (await unlinkPreview(dev.serial)).length ? 'unlinked' : null
    return (await putToSleep(dev.serial)) ? 'slept' : null
  }

  // ---- Meta Quest: the preview link (adb reverse), remembered with the device so it's always taken away again ----

  const previewPorts = (serial: string): number[] => reg.devices.find((x) => x.serial === serial)?.previewPorts ?? []
  function setPreviewPorts(serial: string, ports: number[]): void {
    const next = [...new Set(ports)].sort((a, b) => a - b)
    if (JSON.stringify(previewPorts(serial)) === JSON.stringify(next)) return
    reg = {
      ...reg,
      devices: reg.devices.map((x) => {
        if (x.serial !== serial) return x
        const { previewPorts: _old, ...rest } = x
        return next.length ? { ...rest, previewPorts: next } : rest
      })
    }
    d.save(reg)
  }

  // Takes every preview link of this headset away; the ports it removed. Never fails a release: a
  // headset that's unplugged has lost its links already.
  async function unlinkPreview(serial: string): Promise<number[]> {
    const ports = previewPorts(serial)
    if (!ports.length) return []
    setPreviewPorts(serial, [])
    if (d.quest && found.some((f) => f.serial === serial && f.ready)) await d.quest.unlink(serial, ports).catch(() => {})
    return ports
  }

  // One piece of work on a headset at a time (a second call waits for the first).
  const questBusy = new Map<string, Promise<unknown>>()
  function questTurn<T>(serial: string, work: () => Promise<T>): Promise<T> {
    const turn = (questBusy.get(serial) ?? Promise.resolve()).then(work, work)
    const settled = turn.catch(() => {})
    questBusy.set(serial, settled)
    void settled.then(() => {
      if (questBusy.get(serial) === settled) questBusy.delete(serial)
    })
    return turn
  }

  // What the last look at a headset found (awake or asleep), shown at once without waiting for the next read.
  function noteQuestStatus(serial: string, r: QuestResult): void {
    if (r.awake === undefined) return
    let touched = false
    found = found.map((f) => {
      if (f.serial !== serial) return f
      const level = r.battery?.level
      const next = { ...f, awake: r.awake ?? null, ...(typeof level === 'number' ? { battery: level, charging: r.battery?.state !== 'not charging' } : {}) }
      touched = touched || JSON.stringify(next) !== JSON.stringify(f)
      return next
    })
    if (touched) d.onChange?.(view())
  }

  // Given back: its screen goes to sleep, so it locks again by its own settings. Only a device that's
  // plugged in and ready; never fails the release.
  async function putToSleep(serial: string): Promise<boolean> {
    readyAt.delete(serial)
    if (!d.sleep || !found.some((f) => f.serial === serial && f.ready)) return false
    try {
      await d.sleep(serial)
      return true
    } catch {
      return false
    }
  }

  // Remove (the user's override on a waiting request).
  function userRemove(serial: string, projectId: string): DevicesView {
    const dev = deviceBySerial(serial)
    const step = removeRequest(leaseOf(dev.serial), String(projectId ?? ''), d.now(), ctxFor(dev))
    if (!step.result.removed) return view()
    reg = { ...reg, leases: { ...reg.leases, [dev.serial]: step.lease } }
    changed()
    sendAll(step.notices)
    return view()
  }

  // The device's Permission setting (right-click menu).
  function setPermission(serial: string, mode: unknown): DevicesView {
    const dev = deviceBySerial(serial)
    const permission: DevicePermission = asDevicePermission(mode)
    reg = { ...reg, devices: reg.devices.map((x) => (x.serial === dev.serial ? { ...x, permission } : x)) }
    changed()
    return view()
  }

  // "Reset approvals": every project is asked again the first time.
  function resetApprovals(serial: string): DevicesView {
    const dev = deviceBySerial(serial)
    reg = { ...reg, devices: reg.devices.map((x) => (x.serial === dev.serial ? { ...x, approvedProjects: [] } : x)) }
    changed()
    return view()
  }

  // ---- The unlock PIN (right-click › Set PIN…, Change PIN…, Clear PIN) ----

  // Wrong PIN tries in a row since it was saved: kept with the device (devices.json), so a restart
  // doesn't lift the pause.
  const wrongTries = (serial: string): number => reg.devices.find((x) => x.serial === serial)?.pinWrongTries ?? 0
  function setWrongTries(serial: string, n: number): void {
    if (wrongTries(serial) === n) return
    reg = {
      ...reg,
      devices: reg.devices.map((x) => {
        if (x.serial !== serial) return x
        const { pinWrongTries: _old, ...rest } = x
        return n > 0 ? { ...rest, pinWrongTries: n } : rest
      })
    }
    changed()
  }

  function setPin(serial: string, pin: unknown): DevicesView {
    const dev = deviceBySerial(serial)
    if (!d.pins) throw new Error('PINs can’t be saved right now.')
    d.pins.set(dev.serial, pin as string) // checks it (devicePinProblem) and encrypts it
    setWrongTries(dev.serial, 0)
    lastWrongAt.delete(dev.serial)
    needsPin.delete(dev.serial)
    d.onChange?.(view())
    evaluate()
    return view()
  }

  // Clearing it also forgets which projects were allowed to unlock with it.
  function clearPin(serial: string): DevicesView {
    const dev = deviceBySerial(serial)
    d.pins?.clear(dev.serial)
    setWrongTries(dev.serial, 0)
    lastWrongAt.delete(dev.serial)
    if (dev.pinApprovedProjects?.length) {
      reg = { ...reg, devices: reg.devices.map((x) => (x.serial === dev.serial ? { ...x, pinApprovedProjects: [] } : x)) }
      changed()
    } else d.onChange?.(view())
    return view()
  }

  // One unlock card per project and device at a time; one unlock per device at a time.
  const askingUnlock = new Map<string, Promise<boolean>>()
  const unlocking = new Map<string, Promise<UnlockOutcome>>()
  // When the saved PIN last failed (the cool-down), and when each device was last seen ready.
  const lastWrongAt = new Map<string, number>()
  const readyAt = new Map<string, number>()
  const wait = (ms: number): Promise<void> => (d.wait ? d.wait(ms) : Promise.resolve())

  // The user's one-time OK for this project to unlock with the PIN; remembered as soon as they allow
  // (also when the step that asked has stopped waiting).
  function askUnlockOk(projectId: string, dev: RegisteredDevice): Promise<boolean> {
    const key = `${dev.serial}|${projectId}`
    let p = askingUnlock.get(key)
    if (!p) {
      p = d.ask!(projectId, unlockAskQuestion(dev.name, d.nameOf(projectId)), UNLOCK_ASK_DETAIL)
        .then(
          (ok) => ok,
          () => false
        )
        .then((ok) => {
          const now = reg.devices.find((x) => x.serial === dev.serial)
          if (ok && now && !now.pinApprovedProjects?.includes(projectId)) {
            reg = { ...reg, devices: reg.devices.map((x) => (x.serial === dev.serial ? { ...x, pinApprovedProjects: [...(x.pinApprovedProjects ?? []), projectId] } : x)) }
            changed()
          }
          return ok
        })
      askingUnlock.set(key, p)
      void p.finally(() => askingUnlock.delete(key))
    }
    return p
  }

  // The one unlock of a device at a time (a second caller shares it). The PIN is read here and goes
  // only to d.unlock; whatever comes back has it taken out.
  function runUnlock(dev: RegisteredDevice, withPin: boolean): Promise<UnlockOutcome> {
    const running = unlocking.get(dev.serial)
    if (running) return running
    const job = (async (): Promise<UnlockOutcome> => {
      await refresh()
      if (!found.some((f) => f.serial === dev.serial && f.ready)) return { ok: false, text: `${dev.name} isn’t connected (or isn’t ready), so it can’t be unlocked now.` }
      let pin: string | null = null
      if (withPin) {
        try {
          pin = d.pins?.get(dev.serial) ?? null
        } catch {
          pin = null
        }
        if (!pin) return { ok: false, noPin: true, text: noPinText(dev, false) }
      }
      let out: UnlockOutcome
      try {
        out = await d.unlock!(dev.serial, dev.name, pin)
      } catch {
        out = { ok: false, text: `Couldn’t unlock ${dev.name}: something went wrong talking to it.` }
      }
      if (out.wrongPin) {
        setWrongTries(dev.serial, wrongTries(dev.serial) + 1)
        lastWrongAt.set(dev.serial, d.now())
      } else if (out.ok) {
        setWrongTries(dev.serial, 0)
        readyAt.set(dev.serial, d.now())
      }
      if (out.noPin) markNeedsPin(dev.serial)
      // Never the PIN in a reply, whatever happened.
      return { ...out, text: withoutPin(out.text, pin) }
    })()
    unlocking.set(dev.serial, job)
    void job.finally(() => unlocking.delete(dev.serial))
    return job
  }

  // One unlock attempt for this project, after every check: a PIN saved (or a lock that needs none),
  // not paused after wrong tries, not in the cool-down, the user's OK for this project. At most one
  // PIN is typed per call, and never again inside the cool-down.
  async function unlockFor(projectId: string, dev: RegisteredDevice, o: { locked: boolean; cardWaitMs?: number }): Promise<{ ok: boolean; text: string }> {
    if (!hasPin(dev.serial)) {
      // A swipe-only lock needs no PIN: opened without typing anything.
      const type = d.lockType && d.unlock ? await d.lockType(dev.serial).catch((): LockType => 'unknown') : 'unknown'
      if (type === 'none') return runUnlock(dev, false)
      markNeedsPin(dev.serial)
      return { ok: false, text: noPinText(dev, o.locked) }
    }
    if (wrongTries(dev.serial) >= MAX_WRONG_PIN_TRIES)
      return { ok: false, text: `Still locked: unlocking ${dev.name} is paused because its saved PIN didn’t work ${MAX_WRONG_PIN_TRIES} times, so check the PIN. Ask the user to check it (right-click the device › Change PIN…) or unlock it themselves.` }
    const wrongAt = lastWrongAt.get(dev.serial)
    if (wrongAt !== undefined && d.now() - wrongAt < PIN_COOLDOWN_MS) return { ok: false, text: stillLockedText(dev.name) }
    if (!d.unlock) return { ok: false, text: 'Unlocking devices isn’t available right now.' }
    // Asked once per project (and again after the PIN is cleared).
    if (!dev.pinApprovedProjects?.includes(projectId) && !reg.devices.find((x) => x.serial === dev.serial)?.pinApprovedProjects?.includes(projectId)) {
      if (!d.ask) return { ok: false, text: `Unlocking ${dev.name} needs the user’s OK, and it can’t be asked right now.` }
      const card = askUnlockOk(projectId, dev)
      const answer = o.cardWaitMs && d.deadline ? await Promise.race([card, d.deadline(o.cardWaitMs).then((): 'waiting' => 'waiting')]) : await card
      if (answer === 'waiting') return { ok: false, text: `Unlocking ${dev.name} waits for the user’s OK on a card in this project’s chat. Run the step again once they’ve answered.` }
      if (!answer) return { ok: false, text: `The user said not now to unlocking ${dev.name} with the saved PIN. Don't try again; if you need it unlocked, ask the user to unlock it.` }
      // The device may have been taken back while the card waited.
      if (leaseOf(dev.serial).holder?.projectId !== projectId) return { ok: false, text: `Your project no longer holds ${dev.name}, so it wasn’t unlocked.` }
    }
    return runUnlock(dev, true)
  }

  const deviceReady = (serial: string) => found.some((f) => f.serial === serial && f.ready)

  async function toolUnlock(projectId: string, args: any): Promise<ToolResult> {
    const which = findDevice(reg.devices, args?.device)
    if ('error' in which) return text(which.error, true)
    const dev = which.device
    // A Meta Quest has no lock screen: said plainly, and nothing is sent to it (never a wake key press).
    if (dev.kind === 'quest') return text(questUnlockText(dev.name))
    if (leaseOf(dev.serial).holder?.projectId !== projectId)
      return text(`Your project doesn’t hold ${dev.name}. Ask for it with request_device first, and unlock it once it’s yours.`, true)
    // Already awake and unlocked: said without sending it anything.
    if (d.lockState) {
      await unlocking.get(dev.serial)?.catch(() => null)
      await refresh()
      if (deviceReady(dev.serial)) {
        const info = await d.lockState(dev.serial).catch(() => null)
        if (info && info.awake !== false && info.lock === 'unlocked') {
          readyAt.set(dev.serial, d.now())
          return text(`Unlocked: ${dev.name} is already awake and unlocked.`)
        }
      }
    }
    const r = await unlockFor(projectId, dev, { locked: false })
    return text(r.text, !r.ok)
  }

  // ---- Before a screen step: awake and unlocked ----

  // Makes the device ready for a screenshot or a screen step: read its state (read only); already
  // awake and unlocked, nothing is sent; a screen that's off with no lock screen is turned on; a lock
  // screen gets one unlock with the saved PIN. Never alongside an unlock (no picture while the PIN is
  // typed). A lock state it can't read is never typed into.
  async function ensureReady(projectId: string, dev: RegisteredDevice, purpose: AdbStepKind): Promise<ReadyResult> {
    // The Meta Quest branch: no lock screen, so its lock state is never read, it is never woken or
    // unlocked, and a step on it is never refused as "device locked". A black picture or a step that
    // does nothing means the headset may be asleep (nobody is wearing it): the agent is told so.
    if (dev.kind === 'quest') {
      if (purpose === 'screenshot') return { ready: true, note: questScreenshotNote(dev.name) }
      return found.some((f) => f.serial === dev.serial && f.awake === false) ? { ready: true, note: questAsleepNote(dev.name) } : { ready: true }
    }
    if (!d.lockState) return { ready: true }
    await unlocking.get(dev.serial)?.catch(() => null)
    const fresh = readyAt.get(dev.serial)
    if (purpose === 'action' && fresh !== undefined && d.now() - fresh < READY_FRESH_MS) return { ready: true }
    const read = () => d.lockState!(dev.serial).catch((): DeviceLockInfo | null => null)
    let info = await read()
    if (!info) return { ready: true, note: unknownNote(dev.name) } // adb couldn't read it: the step itself will say why
    if (info.awake !== false && info.lock === 'unlocked') {
      readyAt.set(dev.serial, d.now())
      return { ready: true }
    }
    // The screen is off and no lock screen was seen: turning it on types nothing.
    if (info.lock !== 'locked' && info.awake === false && d.wake) {
      await d.wake(dev.serial).catch(() => {})
      await wait(400)
      info = (await read()) ?? info
      if (info.awake !== false && info.lock === 'unlocked') {
        readyAt.set(dev.serial, d.now())
        return { ready: true, note: `Evani.App turned ${dev.name}’s screen on before this step.` }
      }
    }
    if (info.lock === 'unknown') {
      if (info.awake === false) return { ready: false, text: lockedStepText(dev, purpose, 'screen-off', 'Its screen didn’t come on. Ask the user to check it.') }
      return { ready: true, note: unknownNote(dev.name) }
    }
    if (info.lock === 'unlocked') return { ready: false, text: lockedStepText(dev, purpose, 'screen-off', 'Its screen didn’t come on. Ask the user to check it.') }
    // Locked: one unlock with the saved PIN.
    const r = await unlockFor(projectId, dev, { locked: true, cardWaitMs: UNLOCK_CARD_WAIT_MS })
    if (!r.ok) return { ready: false, text: lockedStepText(dev, purpose, 'locked', r.text) }
    return { ready: true, note: `Evani.App woke ${dev.name} and unlocked it with its saved PIN before this step.` }
  }

  // A Bash or PowerShell step an agent is about to run: its adb screenshots and screen steps on a
  // device this project holds wait until that device is awake and unlocked, or are refused with the
  // locked mark. Devices it doesn't hold, emulators and every other command are left alone.
  async function adbGuard(projectId: string, toolName: string, toolInput: unknown): Promise<AdbGuardResult> {
    const steps = adbSteps(toolName, toolInput)
    if (!steps.length || !d.lockState) return {}
    await refresh()
    const mine = reg.devices.filter((x) => leaseOf(x.serial).holder?.projectId === projectId && deviceReady(x.serial))
    const targets = new Map<string, { dev: RegisteredDevice; purpose: AdbStepKind }>()
    for (const s of steps) {
      const dev = s.serial ? mine.find((x) => x.serial === s.serial) : mine.length === 1 ? mine[0] : undefined
      if (!dev) continue
      const before = targets.get(dev.serial)
      targets.set(dev.serial, { dev, purpose: before?.purpose === 'screenshot' || s.kind === 'screenshot' ? 'screenshot' : 'action' })
    }
    const notes: string[] = []
    for (const { dev, purpose } of targets.values()) {
      const r = await ensureReady(projectId, dev, purpose)
      if (!r.ready) return { deny: r.text }
      if (r.note) notes.push(r.note)
    }
    return notes.length ? { note: notes.join(' ') } : {}
  }

  // One card per request: the same project asking twice while a card waits shares it.
  const asking = new Map<string, Promise<boolean>>()
  function askUser(dev: RegisteredDevice, projectId: string, plan: string): Promise<boolean> {
    const key = `${dev.serial}|${projectId}`
    let p = asking.get(key)
    if (!p) {
      const q = askQuestion(d.nameOf(projectId), dev.name, plan)
      p = d.ask!(projectId, q, plan).then(
        (ok) => ok,
        () => false
      )
      asking.set(key, p)
      void p.finally(() => asking.delete(key))
    }
    return p
  }

  // ---- The agents' tools (bound to their own project) ----

  async function toolList(projectId: string): Promise<ToolResult> {
    await refresh()
    return text(devicesText(view().devices, projectId))
  }

  async function toolRequest(projectId: string, args: any): Promise<ToolResult> {
    const which = findDevice(reg.devices, args?.device)
    if ('error' in which) return text(which.error, true)
    const dev = which.device
    await refresh()
    const plan = String(args?.plan ?? '').replace(/\s+/g, ' ').trim()
    if (d.ask && plan) {
      const lease = leaseOf(dev.serial)
      const inLine = lease.holder?.projectId === projectId || lease.queue.some((q) => q.projectId === projectId)
      const mode = asDevicePermission(dev.permission)
      const decision = decideDeviceAccess({ mode, approved: !!dev.approvedProjects?.includes(projectId), inLine })
      if (decision === 'ask') {
        if (!(await askUser(dev, projectId, plan))) return text(declinedText(dev.name), true)
        // Remember the Allow under "Ask the first time" (the setting may have changed while the card waited).
        const now = reg.devices.find((x) => x.serial === dev.serial)
        if (now) {
          const approvedProjects = approvedAfterAllow(asDevicePermission(now.permission), now.approvedProjects ?? [], projectId)
          if (approvedProjects !== (now.approvedProjects ?? [])) {
            reg = { ...reg, devices: reg.devices.map((x) => (x.serial === dev.serial ? { ...x, approvedProjects } : x)) }
            changed()
          }
        }
      }
    }
    const step = requestDevice(leaseOf(dev.serial), projectId, args?.plan, d.now(), ctxFor(dev))
    if (step.result.status === 'error') return text(step.result.message, true)
    reg = { ...reg, leases: { ...reg.leases, [dev.serial]: step.lease } }
    changed()
    sendAll(step.notices)
    // Waiting for someone else's turn: look again once it has been long enough to ask the user.
    if (step.result.status === 'queued' && !step.result.alsoHolder) d.later?.(DEVICE_QUEUE_MS + 1000, evaluate)
    const said = requestText(step.result, viewOf(dev))
    // A Meta Quest: how to test on it, and that nobody but the user wakes it.
    if (dev.kind === 'quest' && step.result.status === 'granted')
      return text(`${said}\nTo test on it, call headset_preview with action "open" and the preview’s localhost address. Evani.App never wakes a headset: if it’s asleep, ask the user to put it on.`)
    return text(said)
  }

  async function toolRelease(projectId: string, args: any): Promise<ToolResult> {
    const which = findDevice(reg.devices, args?.device)
    if ('error' in which) return text(which.error, true)
    const dev = which.device
    const step = releaseDevice(leaseOf(dev.serial), projectId, args?.note, d.now(), ctxFor(dev))
    if (step.result.status === 'error') return text(step.result.message, true)
    reg = { ...reg, leases: { ...reg.leases, [dev.serial]: step.lease } }
    if (step.result.status === 'released') needsPin.delete(dev.serial)
    changed()
    sendAll(step.notices)
    // The job is done: its screen goes to sleep so it locks again (the owner's default). A Meta Quest
    // is sent no key press: its preview link is taken away instead.
    const after = step.result.status === 'released' ? await givenBack(dev) : null
    const said = releaseText(step.result, viewOf(dev), d.nameOf)
    return text(after === 'slept' ? `${said} Evani.App put its screen to sleep so it locks again.` : after === 'unlinked' ? `${said} Evani.App took away the preview link between the headset and this computer.` : said)
  }

  // headset_preview: this project's preview on a Meta Quest it holds. open: the link (adb reverse on
  // the preview's port), the page in Meta Quest Browser, then whether it loaded and whether VR is
  // available; never more than that (a person presses "Enter VR" inside the headset). capture: a
  // picture from the headset's own screenshot. close: the link taken away. Nothing here wakes the
  // headset or changes anything on it.
  async function toolHeadset(projectId: string, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? '')
    if (action !== 'open' && action !== 'capture' && action !== 'close') return text('Say what to do: action is "open", "capture" or "close".', true)
    const which = findDevice(reg.devices, args?.device)
    if ('error' in which) return text(which.error, true)
    const dev = which.device
    if (dev.kind !== 'quest') return text(`${dev.name} is a ${deviceKindWords(dev.kind)}, not a ${QUEST_LABEL} headset. headset_preview is for a ${QUEST_LABEL} only; on a phone or tablet use adb as before.`, true)
    if (leaseOf(dev.serial).holder?.projectId !== projectId) return text(`Your project doesn’t hold ${dev.name}. Ask for it with request_device first, and use it once it’s yours.`, true)
    const quest = d.quest
    if (!quest) return text('Opening a preview on a headset isn’t available right now.', true)
    if (action === 'close') {
      const ports = await questTurn(dev.serial, () => unlinkPreview(dev.serial))
      return text(ports.length ? `The preview link between ${dev.name} and this computer is removed (port ${ports.join(', ')}).` : `${dev.name} had no preview link from Evani.App; nothing to remove.`)
    }
    await refresh()
    const seen = found.find((f) => f.serial === dev.serial)
    const link = questLink(seen?.state, !!seen?.ready)
    if (link !== 'connected') return text(questNotConnectedText(dev.name, link), true)
    if (action === 'capture') {
      const dir = quest.shotDir?.(projectId) ?? null
      if (!dir) return text('There is no project folder to save the picture in.', true)
      return questTurn(dev.serial, async () => {
        const r = await quest.capture(dev.serial, dir).catch((): QuestResult => ({ ok: false, step: 'failed' }))
        noteQuestStatus(dev.serial, r.step === 'asleep' ? { ...r, awake: false } : r)
        // Only when the headset's own screenshot didn't answer (never when it's asleep: that picture is black).
        const plain = !r.ok && r.step !== 'asleep' && r.step !== 'files' && quest.plainShot ? await quest.plainShot(dev.serial, dir).catch(() => null) : null
        const said = captureText(dev.name, r, plain)
        return text(said.text, said.isError)
      })
    }
    const target = previewTarget(args?.url)
    if (!target.ok) return text(target.text, true)
    if (quest.portAnswers && !(await quest.portAnswers(target.port).catch(() => true)))
      return text(`Nothing on this computer answers at localhost:${target.port}, so there is no preview to open. Start the preview first, then try again.`, true)
    return questTurn(dev.serial, async () => {
      // Remembered before anything is sent, so the link is taken away again whatever happens next.
      const before = previewPorts(dev.serial)
      setPreviewPorts(dev.serial, [...before, target.port])
      const r = await quest.open(dev.serial, target.url, target.port).catch((): QuestResult => ({ ok: false, step: 'failed' }))
      // Found asleep before anything was linked: nothing to take away later.
      if (r.step === 'asleep' && r.port === undefined) setPreviewPorts(dev.serial, before)
      noteQuestStatus(dev.serial, r.step === 'asleep' ? { ...r, awake: false } : r)
      // The headset may have been taken back while the page opened: its release found no link yet, so
      // the one just made is taken away here.
      if (leaseOf(dev.serial).holder?.projectId !== projectId) {
        setPreviewPorts(dev.serial, previewPorts(dev.serial).filter((p) => p !== target.port))
        await quest.unlink(dev.serial, [target.port]).catch(() => {})
      }
      const said = openText(dev.name, target.url, r)
      return text(said.text, said.isError)
    })
  }

  return { view, refresh, add, userRelease, userRemove, setPermission, resetApprovals, setPin, clearPin, toolList, toolRequest, toolRelease, toolUnlock, toolHeadset, ensureReady, adbGuard }
}

export type DeviceDesk = ReturnType<typeof createDeviceDesk>

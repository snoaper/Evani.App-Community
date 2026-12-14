// Test devices (phones, tablets and Meta Quest headsets plugged in over USB) and their planners: what
// the main process (src/main/devices.ts, deviceLeaseCore.ts) sends the sidebar's
// Devices section (DevicesSection.tsx). No Electron, no Node: the window loads it too.

// 'quest': a Meta Quest headset (Quest 2, 3, 3S). Shown as "Meta Quest"; it has no lock screen, sleeps
// when nobody wears it, and a project's preview opens on it in Meta Quest Browser (src/main/questCore.ts).
export type DeviceKind = 'phone' | 'tablet' | 'quest'

export const QUEST_LABEL = 'Meta Quest'
// The words for a device in a sentence: "a phone", "a tablet", "a Meta Quest headset".
export const deviceKindWords = (kind: DeviceKind): string => (kind === 'quest' ? `${QUEST_LABEL} headset` : kind)
// The short word cards use: "Your phone …", "Your headset …".
export const deviceKindShort = (kind: DeviceKind): string => (kind === 'quest' ? 'headset' : kind)

// Whether agents must ask the user before using a device (src/main/deviceAskCore.ts):
// 'always' = every time, 'first' = the first time each project uses it, 'never' = no card.
export type DevicePermission = 'always' | 'first' | 'never'
export const DEFAULT_DEVICE_PERMISSION: DevicePermission = 'first'

// A device the user added to Evani.App ("Add to Evani.App"), kept by its serial.
export interface RegisteredDevice {
  serial: string
  name: string // "Samsung SM-G991B (phone)", or what the user typed
  kind: DeviceKind
  model: string
  addedAt: number
  permission?: DevicePermission // unset = the default ("Ask the first time")
  approvedProjects?: string[] // projects the user allowed under "Ask the first time"
  pinApprovedProjects?: string[] // projects the user let unlock it with the saved PIN (asked once per project)
  pinWrongTries?: number // wrong PIN tries in a row since it was saved (kept across restarts; unlocking pauses at the limit)
  // A Meta Quest: the ports on the headset that Evani.App pointed at this computer for a preview
  // (adb reverse), so they can be taken away again when the headset is given back.
  previewPorts?: number[]
}

// What `adb devices -l` (and two getprops) found plugged in right now.
export interface DetectedDevice {
  serial: string
  model: string
  manufacturer: string
  kind: DeviceKind
  ready: boolean // "device" (not "unauthorized" or "offline")
  name?: string // a friendly name to pre-fill ("Samsung SM-G991B (phone)")
  state: string
  // A Meta Quest that's ready: whether its display is awake (null: couldn't be read) and its battery.
  awake?: boolean | null
  battery?: number // per cent
  charging?: boolean
}

// A project's turn with a device: the plain-language work plan it gave.
export interface DeviceRequest {
  projectId: string
  plan: string
  at: number // asked (a queued request keeps its place when its plan is updated)
}

export interface DeviceHolder extends DeviceRequest {
  since: number // got the device
  toldWaiting?: boolean // told once that another project is waiting
}

export interface DeviceHistoryEntry {
  projectId: string
  plan: string
  since: number
  until: number
  note?: string
  byUser?: boolean // the user pressed Release (a manual override)
}

export interface DeviceLease {
  holder: DeviceHolder | null
  queue: DeviceRequest[] // in the order they asked
  history: DeviceHistoryEntry[] // newest first, at most HISTORY_MAX
  lastReleasedBy?: string // the project that last let go (the last-holder penalty)
}

export const HISTORY_MAX = 10

// ---- What the window shows ----

export interface DeviceQueueView extends DeviceRequest {
  projectName: string
  position: number // 1 = next
}

export interface DeviceView extends RegisteredDevice {
  permission: DevicePermission
  approvedProjects: string[]
  connected: boolean
  hasPin?: boolean // an unlock PIN is saved for it (the PIN itself never leaves the main process)
  needsPin?: boolean // a project's step found it locked with no PIN saved (the user gets one "add its PIN" card)
  state?: string // adb's word when plugged in but not ready ("unauthorized")
  // A connected Meta Quest: awake (false: asleep, nobody is wearing it; null: not known) and battery.
  awake?: boolean | null
  battery?: number
  charging?: boolean
  holder: (DeviceHolder & { projectName: string }) | null
  queue: DeviceQueueView[]
  history: (DeviceHistoryEntry & { projectName: string })[]
}

export interface DevicesView {
  devices: DeviceView[]
  found: DetectedDevice[] // plugged in but not added yet
  adb: 'ok' | 'missing' | 'error' | 'unknown'
  adbDetail?: string
  checkedAt: number
}

export const EMPTY_DEVICES_VIEW: DevicesView = { devices: [], found: [], adb: 'unknown', checkedAt: 0 }

// "Try again" in the Meta Quest set-up guide (src/main/devices.ts): what this computer sees.
//   usb   'seen'     Windows sees a headset on a cable (whatever adb says)
//         'problem'  Windows sees it, but its driver isn't working
//         'none'     Windows sees no headset
//         'unknown'  not looked (not Windows, or the look failed)
export type QuestUsb = 'seen' | 'problem' | 'none' | 'unknown'
export interface QuestCheck {
  usb: QuestUsb
  view: DevicesView
}

// One line for a device row: "Free", "In use by Website", "2 waiting".
export function deviceStatusLine(d: Pick<DeviceView, 'holder' | 'queue'>): string {
  if (!d.holder) return d.queue.length ? `${d.queue.length} waiting` : 'Free'
  return `In use by ${d.holder.projectName}`
}

// The three choices, in plain words (the device's right-click menu).
export const DEVICE_PERMISSION_CHOICES: { value: DevicePermission; label: string; hint: string; short: string }[] = [
  { value: 'always', label: 'Always ask', hint: 'Every time an agent wants to use it, you get an Allow or Decline card first.', short: 'Always asks' },
  { value: 'first', label: 'Ask the first time', hint: 'You are asked the first time each project uses it. After you allow, that project can use it without asking again.', short: 'Asks first' },
  { value: 'never', label: 'Never ask', hint: 'Agents can use it whenever it is free.', short: 'Never asks' }
]

export const devicePermissionShort = (p: DevicePermission): string => DEVICE_PERMISSION_CHOICES.find((c) => c.value === p)?.short ?? 'Asks first'

export const asDevicePermission = (v: unknown): DevicePermission => (v === 'always' || v === 'never' || v === 'first' ? v : DEFAULT_DEVICE_PERMISSION)

// ---- The unlock PIN (right-click › Set PIN…; kept encrypted by src/main/devicePinCore.ts) ----
// Android's lock screen takes a PIN (digits) or a password (letters, digits and symbols, no
// spaces). A pattern lock can't be typed, so it can't be unlocked this way.
export const DEVICE_PIN_MIN = 4
export const DEVICE_PIN_MAX = 32

// Why a PIN can't be saved, in plain words (null: it can).
export function devicePinProblem(pin: unknown): string | null {
  if (typeof pin !== 'string' || !pin.length) return 'Type the PIN or password.'
  if (pin.length < DEVICE_PIN_MIN) return `A PIN has at least ${DEVICE_PIN_MIN} characters.`
  if (pin.length > DEVICE_PIN_MAX) return `That's longer than ${DEVICE_PIN_MAX} characters.`
  if (!/^[\x21-\x7e]+$/.test(pin)) return 'Use digits, letters and symbols only (no spaces or accented letters).'
  // The device's typing tool turns "%s" into a space, so a % can't be typed reliably.
  if (pin.includes('%')) return 'The % sign can’t be typed on the device. Use a PIN or password without it.'
  return null
}

// ---- Meta Quest (the sidebar's Devices section) ----

// The headset's connection, in the four states the user is told about.
export type QuestLink = 'connected' | 'waiting' | 'offline' | 'none'

// adb's word for a plugged-in device as one of those states: "device" is connected, "unauthorized"
// waits for the question inside the headset, anything else isn't answering.
export const questLink = (state: string | undefined, connected: boolean): QuestLink =>
  connected ? 'connected' : !state ? 'none' : state === 'unauthorized' || state === 'authorizing' ? 'waiting' : 'offline'

// One plain line per state, for the row, its tooltip and list_devices.
export function questLinkLine(link: QuestLink, d: { awake?: boolean | null; battery?: number } = {}): string {
  if (link === 'waiting') return 'Waiting for you: put the headset on and choose Always allow'
  if (link === 'offline') return 'Not answering: unplug its cable and plug it in again'
  if (link === 'none') return 'Not connected'
  const battery = typeof d.battery === 'number' ? `, battery ${d.battery}%` : ''
  return d.awake === false ? `Connected, asleep (put it on to wake it)${battery}` : d.awake === true ? `Connected, awake${battery}` : `Connected${battery}`
}

// What to say when a headset didn't respond or a picture came out black: never "locked" (a Quest
// has no lock screen; it sleeps when nobody wears it).
export const QUEST_ASLEEP = 'the headset may be asleep: put it on'

// The set-up guide shown while no headset is connected. Evani.App's own words; the steps are Meta's
// developer set-up: an organisation and a verified account, developer mode, the Windows driver, a
// data cable, and "Always allow" inside the headset.
export const QUEST_SETUP_STEPS: readonly { title: string; text: string }[] = [
  { title: 'Make a developer account', text: 'On Meta’s developer website, create an organisation (any name will do) and verify your account.' },
  { title: 'Switch on developer mode', text: 'In the Meta Horizon app on your phone, open Devices, pick your headset, then Headset settings, and switch on Developer mode.' },
  { title: 'Install the Windows driver', text: 'Download Meta’s “Oculus ADB Drivers” for Windows, unzip it, right-click the file whose name ends in .inf and choose Install.' },
  { title: 'Plug in the cable', text: 'Connect the headset to this computer with a USB-C cable that carries data (a charge-only cable won’t work).' },
  { title: 'Allow it inside the headset', text: 'Put the headset on. When it asks about USB debugging, tick “Always allow from this computer” and choose Allow.' }
]
export const QUEST_SETUP_LINK = 'https://developers.meta.com/horizon/documentation/native/android/mobile-device-setup'

// What "Try again" found, in one plain line (null: a headset is there now, so there's nothing to say).
export function questCheckLine(usb: QuestUsb, o: { adb: DevicesView['adb']; waiting: boolean; found: boolean }): string | null {
  if (o.found) return null
  if (o.adb === 'missing') return 'This computer is missing adb (Android platform tools), which Evani.App uses to reach the headset.'
  if (o.waiting) return 'Something is plugged in and waiting. If it’s your headset, put it on and choose Always allow.'
  if (usb === 'problem') return 'Windows can see the headset, but its driver isn’t working. Install the Windows driver (step 3), then unplug the cable and plug it in again.'
  if (usb === 'seen') return 'Windows can see the headset, but it isn’t offering a test connection yet. Check developer mode is on (step 2) and the driver is installed (step 3), then look inside the headset for the Allow question.'
  if (usb === 'none') return 'No headset found. Check the headset is switched on and the cable carries data, then try again.'
  return 'No headset found yet. Check the steps above, then try again.'
}

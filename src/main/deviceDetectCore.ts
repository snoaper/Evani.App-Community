// Test devices plugged into this computer over USB, as adb reports them, and
// the saved list of the ones added to Evani.App. Only reading: `adb devices -l`
// and two getprops per new device (src/main/devices.ts runs them). Nothing here
// installs, taps or otherwise drives a device.
// No Electron: tests/devices.test.mjs runs it in Node.

import path from 'node:path'
import { asDevicePermission, type DetectedDevice, type DeviceKind, type DeviceLease, type RegisteredDevice } from '../shared/devices'
import { parseLease } from './deviceLeaseCore'

export interface AdbLine {
  serial: string
  state: string // device, unauthorized, offline, ...
  model?: string // from "model:SM_G991B" (underscores for spaces)
}

// `adb devices -l`: "R5CR218DJYB  device product:o1sxeea model:SM_G991B device:o1s transport_id:2"
export function parseAdbDevices(text: string): AdbLine[] {
  const out: AdbLine[] = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^List of devices/i.test(line) || line.startsWith('*')) continue
    const m = /^(\S+)\s+(\S+)(.*)$/.exec(line)
    if (!m) continue
    const model = /\bmodel:(\S+)/.exec(m[3])?.[1]?.replace(/_/g, ' ')
    out.push({ serial: m[1], state: m[2], ...(model ? { model } : {}) })
  }
  return out
}

// ro.build.characteristics is "tablet" (or "nosdcard,tablet") on tablets; anything else is a phone.
export const kindOf = (characteristics: string): DeviceKind => (/\btablet\b/i.test(characteristics) ? 'tablet' : 'phone')

// ---- What a device says about itself (read once per serial, read only) ----

export interface DeviceProps {
  model: string // ro.product.model
  characteristics: string // ro.build.characteristics
  manufacturer: string // ro.product.manufacturer
  device?: string // ro.product.device (the codename)
  brand?: string // ro.product.brand
  features?: string // `pm list features`: one "feature:<name>" per line
}

// One line for the device's shell. The first three answers are the ones phones and tablets always
// gave; the rest tell a Meta Quest from them.
export const PROPS_COMMAND =
  'getprop ro.product.model; getprop ro.build.characteristics; getprop ro.product.manufacturer; getprop ro.product.device; getprop ro.product.brand; echo ---; pm list features 2>/dev/null'

export function parseProps(text: string): DeviceProps {
  const [head, ...tail] = String(text ?? '').split(/^---\s*$/m)
  const [model = '', characteristics = '', manufacturer = '', device = '', brand = ''] = head.split(/\r?\n/).map((s) => s.trim())
  return { model, characteristics, manufacturer, device, brand, features: tail.join('\n').trim() }
}

// The signs of a Meta Quest (Quest 2, 3, 3S; Horizon OS), kept as data so a wrong or missing one is a
// one-line fix. Not yet checked on a real headset: the model names are the ones Meta sells them under,
// the codenames come from news reports, and the system features are the ones VR apps ask for.
export const QUEST_SIGNS = {
  makers: ['oculus', 'meta'], // ro.product.manufacturer or ro.product.brand
  model: /\bquest\b/i, // "Quest 2", "Quest 3", "Quest 3S", "Meta Quest 3"
  codenames: ['hollywood', 'eureka', 'panther'], // ro.product.device: Quest 2, Quest 3, Quest 3S (unverified)
  features: ['android.hardware.vr.headtracking', 'oculus.hardware.standalone_vr', 'com.oculus.feature', 'horizonos'] // in `pm list features`
}

// Which signs a device shows.
export function questSigns(p: DeviceProps): { maker: boolean; model: boolean; codename: boolean; feature: boolean } {
  const low = (s: string | undefined) => String(s ?? '').trim().toLowerCase()
  const features = low(p.features)
  return {
    maker: QUEST_SIGNS.makers.includes(low(p.manufacturer)) || QUEST_SIGNS.makers.includes(low(p.brand)),
    model: QUEST_SIGNS.model.test(p.model ?? ''),
    codename: QUEST_SIGNS.codenames.includes(low(p.device)),
    feature: QUEST_SIGNS.features.some((f) => features.includes(f))
  }
}

// A Meta Quest shows at least two of the signs: never the model name alone (a phone can be called
// anything), and never the maker alone.
export function isQuest(p: DeviceProps): boolean {
  const s = questSigns(p)
  return [s.maker, s.model, s.codename, s.feature].filter(Boolean).length >= 2
}

export const kindFromProps = (p: DeviceProps): DeviceKind => (isQuest(p) ? 'quest' : kindOf(p.characteristics))

// ---- Does Windows itself see a headset on a cable? (the set-up guide's "Try again") ----

// The USB maker numbers a Quest shows Windows (2833: Oculus VR). Data, like the signs above.
export const QUEST_USB_VENDOR_IDS = ['2833']

// Read only: the status of each plugged-in USB device from that maker, one per line ("OK", "Error", "Unknown").
export const QUEST_USB_COMMAND = `Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match '^USB\\\\VID_(${QUEST_USB_VENDOR_IDS.join('|')})' } | ForEach-Object { $_.Status }`

// 'seen': Windows has it and at least one part of it works; 'problem': it's there but no part works
// (its driver is missing or broken); 'none': nothing from that maker is plugged in.
export function questUsbFrom(output: string): 'seen' | 'problem' | 'none' {
  const states = String(output ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  if (!states.length) return 'none'
  return states.includes('ok') ? 'seen' : 'problem'
}

const brand = (m: string) => {
  const s = m.trim()
  if (!s) return ''
  return s.length <= 3 ? s.toUpperCase() : s[0].toUpperCase() + s.slice(1).toLowerCase()
}

// A friendly name to pre-fill: "Pixel 8 (phone)", "Samsung SM-G991B (phone)", "Lenovo TB305FU (tablet)".
export function friendlyName(manufacturer: string, model: string, kind: DeviceKind): string {
  // "Meta Quest 3 (headset)": the name it is sold under, whatever the maker field says.
  if (kind === 'quest') {
    const named = QUEST_SIGNS.model.test(model) ? model.trim() : 'Quest'
    return `${/^meta\b/i.test(named) ? named : `Meta ${named}`} (headset)`
  }
  const mk = brand(manufacturer)
  const md = model.trim() || 'Android device'
  const named = !mk || md.toLowerCase().startsWith(mk.toLowerCase()) || /^pixel\b/i.test(md) || /^galaxy\b/i.test(md)
  return `${named ? md : `${mk} ${md}`} (${kind})`
}

export function isUsableSerial(serial: string): boolean {
  // Plugged-in devices only: never App Studio's emulators.
  return !!serial && !/^emulator-\d+$/.test(serial) && serial.length <= 120
}

// ---- The saved list (devices.json in Evani.App's data folder) ----

export interface DeviceRegistry {
  devices: RegisteredDevice[]
  leases: Record<string, DeviceLease>
}

export const registryFile = (userData: string) => path.join(userData, 'devices.json')

export function parseRegistry(text: string): DeviceRegistry {
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    return { devices: [], leases: {} }
  }
  const devices: RegisteredDevice[] = []
  for (const d of Array.isArray(raw?.devices) ? raw.devices : []) {
    if (!d || typeof d.serial !== 'string' || !isUsableSerial(d.serial) || devices.some((x) => x.serial === d.serial)) continue
    const kind: DeviceKind = d.kind === 'tablet' ? 'tablet' : d.kind === 'quest' ? 'quest' : 'phone'
    const previewPorts = kind === 'quest' ? (Array.isArray(d.previewPorts) ? d.previewPorts : []).filter((x: unknown): x is number => Number.isInteger(x) && (x as number) > 0 && (x as number) < 65536) : []
    const approved = (Array.isArray(d.approvedProjects) ? d.approvedProjects : []).filter((x: unknown): x is string => typeof x === 'string' && !!x)
    const pinApproved = (Array.isArray(d.pinApprovedProjects) ? d.pinApprovedProjects : []).filter((x: unknown): x is string => typeof x === 'string' && !!x)
    devices.push({
      serial: d.serial,
      name: String(d.name || d.model || d.serial).slice(0, 80),
      kind,
      model: String(d.model ?? ''),
      addedAt: Number(d.addedAt) || 0,
      ...(d.permission === 'always' || d.permission === 'never' || d.permission === 'first' ? { permission: asDevicePermission(d.permission) } : {}),
      ...(approved.length ? { approvedProjects: [...new Set<string>(approved)] } : {}),
      ...(pinApproved.length ? { pinApprovedProjects: [...new Set<string>(pinApproved)] } : {}),
      ...(Number.isInteger(d.pinWrongTries) && d.pinWrongTries > 0 ? { pinWrongTries: Math.min(d.pinWrongTries, 99) } : {}),
      ...(previewPorts.length ? { previewPorts: [...new Set<number>(previewPorts)] } : {})
    })
  }
  const leases: Record<string, DeviceLease> = {}
  for (const d of devices) if (raw?.leases?.[d.serial]) leases[d.serial] = parseLease(raw.leases[d.serial])
  return { devices, leases }
}

export const registryText = (r: DeviceRegistry): string => JSON.stringify({ version: 1, devices: r.devices, leases: r.leases }, null, 2)

// What the sidebar offers to add: plugged in, ready or not, and not added yet.
export function newlyFound(found: DetectedDevice[], devices: RegisteredDevice[]): DetectedDevice[] {
  return found.filter((f) => !devices.some((d) => d.serial === f.serial))
}

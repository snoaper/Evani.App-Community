// The Evani.Link status box's device icons (components/LinkQuickSwitch.tsx): which kind of computer this PC and the
// linked PC are, and the icon each gets. The owner, 18 Nov 2026: "I also want it to know whether or not it's connecting
// to a PC or a Mac, and preferably if it's connecting to a laptop or a desktop... If it doesn't know that... then we
// just add the ability to pick your own icon." Pure: no Electron, no React (tests/linkDevice.test.mjs).
//
// Where the answer comes from, best first:
//   1. the owner's own pick for that PC (always wins; "Automatic" brings the rest back);
//   2. measured: this PC's chassis type or battery (Windows), its hw.model (macOS); the linked PC's operating system
//      and battery as Evani.Link 0.5.3 already reports them about a paired computer (GET /v1/peers `os`, `resources`);
//   3. a guess from the computer's name ("…-LAPTOP", "iMac");
//   4. nothing known: a plain computer.
// Nothing new travels between the PCs: no Evani.Link message was added, and no serial number, model name or other
// hardware detail is read or kept. Only the operating-system family and "laptop or desktop" are ever stored.

export type LinkDeviceOs = 'windows' | 'mac' | 'other'
export type LinkDeviceForm = 'laptop' | 'desktop' | 'unknown'

export const LINK_DEVICE_ICON_NAMES = ['windows-laptop', 'windows-desktop', 'mac-laptop', 'mac-desktop', 'computer'] as const
export type LinkDeviceIcon = (typeof LINK_DEVICE_ICON_NAMES)[number]

// What the owner can pick for a PC (click its icon in the box).
export const LINK_ICON_CHOICES = ['auto', 'windows-laptop', 'windows-desktop', 'mac-laptop', 'mac-desktop'] as const
export type LinkIconChoice = (typeof LINK_ICON_CHOICES)[number]
export const isIconChoice = (x: unknown): x is LinkIconChoice => typeof x === 'string' && (LINK_ICON_CHOICES as readonly string[]).includes(x)

export const ICON_CHOICE_LABEL: Record<LinkIconChoice, string> = {
  auto: 'Automatic',
  'windows-laptop': 'Windows laptop',
  'windows-desktop': 'Windows desktop',
  'mac-laptop': 'Mac laptop',
  'mac-desktop': 'Mac desktop'
}

// picked: the owner's choice; measured: read from the computer (system) or reported by Evani.Link (link); name: a
// guess from the computer's name; none: not known.
export type LinkDeviceFrom = 'picked' | 'system' | 'link' | 'name' | 'none'

export interface LinkDeviceView {
  os: LinkDeviceOs
  form: LinkDeviceForm
  icon: LinkDeviceIcon // what the box draws
  choice: LinkIconChoice // 'auto' unless the owner picked one
  from: LinkDeviceFrom
}

// The key this PC's own icon choice is kept under (a linked PC's is its Evani.Link device id).
export const THIS_PC_KEY = 'this-pc'
const DEVICE_ID = /^[0-9a-f]{64}$/
export const isDeviceKey = (x: unknown): x is string => x === THIS_PC_KEY || (typeof x === 'string' && DEVICE_ID.test(x))

// ---- The operating-system family ----

// Evani.Link says `windows`, `macos` or `linux` (Rust's own name for the system); Node says `win32` or `darwin`.
export function deviceOs(os: unknown): LinkDeviceOs {
  const s = String(os ?? '').trim().toLowerCase()
  if (s === 'windows' || s === 'win32' || s === 'win') return 'windows'
  if (s === 'macos' || s === 'darwin' || s === 'mac' || s === 'osx') return 'mac'
  return 'other'
}

// ---- Windows: the chassis type ----

// Win32_SystemEnclosure.ChassisTypes (the SMBIOS list). A docked laptop names both its own type and the dock.
const LAPTOP_CHASSIS = new Set([8, 9, 10, 11, 12, 14, 30, 31, 32]) // portable, laptop, notebook, hand held, docking station, sub notebook, tablet, convertible, detachable
const DESKTOP_CHASSIS = new Set([3, 4, 5, 6, 7, 13, 15, 17, 23, 24, 34, 35, 36]) // desktop, low profile, pizza box, mini tower, tower, all in one, space-saving, server, rack, sealed-case, embedded, mini PC, stick PC

export function chassisForm(types: unknown): LinkDeviceForm {
  const list = (Array.isArray(types) ? types : [types]).map((t) => Number(t)).filter((t) => Number.isInteger(t))
  if (list.some((t) => LAPTOP_CHASSIS.has(t))) return 'laptop'
  if (list.some((t) => DESKTOP_CHASSIS.has(t))) return 'desktop'
  return 'unknown' // 1 "other", 2 "unknown" (many virtual machines), or nothing read
}

// The chassis type first; when it says nothing, a battery means a laptop. No battery proves nothing by itself.
export function windowsForm(read: { chassis?: unknown; battery?: unknown } | null | undefined): LinkDeviceForm {
  const byChassis = chassisForm(read?.chassis ?? [])
  if (byChassis !== 'unknown') return byChassis
  return read?.battery === true ? 'laptop' : 'unknown'
}

// ---- macOS: hw.model ----

// `sysctl -n hw.model`: "MacBookPro18,3", "iMac21,1", "Macmini9,1", "MacPro7,1"; newer Macs say only "Mac14,2", which
// names no kind, so a battery (`pmset -g batt` lists an InternalBattery) settles those: with one a laptop, without a desktop.
export function macModelForm(model: unknown, battery?: boolean | null): LinkDeviceForm {
  const m = String(model ?? '').trim()
  if (/^MacBook/i.test(m)) return 'laptop'
  if (/^(iMac|Macmini|MacPro|MacStudio)/i.test(m)) return 'desktop'
  if (/^Mac\d+,\d+$/i.test(m) && typeof battery === 'boolean') return battery ? 'laptop' : 'desktop'
  return 'unknown'
}

// ---- A guess from the computer's name ----

// Windows names a new PC "DESKTOP-" and seven letters and digits whatever it is (a laptop too), so that name says
// nothing. "LAPTOP-…" it gives only to laptops.
const WINDOWS_DEFAULT_NAME = /^DESKTOP-[A-Z0-9]{7}$/i
const LAPTOP_WORDS = /laptop|notebook|book|thinkpad|ideapad|latitude|surface|yoga/
const DESKTOP_WORDS = /desktop|tower|workstation|imac|mac[-_ ]?mini|mac[-_ ]?pro|mac[-_ ]?studio|optiplex/
const token = (name: string, re: RegExp): boolean => name.split(/[^a-z0-9]+/).some((t) => re.test(t))

export function hostnameForm(name: unknown): LinkDeviceForm {
  const raw = String(name ?? '').trim()
  if (!raw || WINDOWS_DEFAULT_NAME.test(raw)) return 'unknown'
  const n = raw.toLowerCase()
  if (LAPTOP_WORDS.test(n) || token(n, /^(lt|nb)\d*$/)) return 'laptop'
  if (DESKTOP_WORDS.test(n) || token(n, /^(dt|ws|nuc)\d*$/)) return 'desktop'
  return 'unknown'
}

// The name alone, for a PC whose operating system wasn't reported (an older Evani.Link): a Mac when it says so,
// otherwise Windows (Evani.Link links Windows PCs and Macs).
export function hostnameOs(name: unknown): LinkDeviceOs {
  const n = String(name ?? '').toLowerCase()
  return /macbook|imac|macmini|macpro|macstudio|apple/.test(n) || token(n, /^mac$/) ? 'mac' : 'windows'
}

// ---- The icon ----

export function deviceIcon(os: LinkDeviceOs, form: LinkDeviceForm): LinkDeviceIcon {
  if (os === 'other' || form === 'unknown') return 'computer'
  return `${os}-${form}` as LinkDeviceIcon
}

const view = (os: LinkDeviceOs, form: LinkDeviceForm, from: LinkDeviceFrom): LinkDeviceView => ({ os, form, icon: deviceIcon(os, form), choice: 'auto', from })

export const UNKNOWN_DEVICE: LinkDeviceView = view('other', 'unknown', 'none')

// This PC, from what was read on it (src/main/linkDeviceCore.ts readThisDevice), else its name, else a plain computer.
export function thisDeviceOf(read: { os: LinkDeviceOs; form: LinkDeviceForm } | null | undefined, name: unknown): LinkDeviceView {
  const os = read?.os ?? 'other'
  if (read && read.form !== 'unknown') return view(os, read.form, 'system')
  const named = hostnameForm(name)
  if (named !== 'unknown') return view(os, named, 'name')
  return view(os, 'unknown', 'none')
}

// A paired computer, from Evani.Link's own report about it (its API.md "Peer"): `os`, and from `resources` only whether
// it has a battery (`battery_percent` is a number only when the computer has one; `power` says mains or battery).
// Nothing else of `resources` is read. No report (an older Evani.Link, or not linked yet): the name's guess.
export function peerDeviceOf(p: any): LinkDeviceView {
  const reported = typeof p?.os === 'string' && p.os.trim() !== ''
  const os = reported ? deviceOs(p.os) : 'other'
  const r = p?.resources
  if (r && typeof r === 'object' && os !== 'other') {
    if (typeof r.battery_percent === 'number' || r.power === 'battery') return view(os, 'laptop', 'link')
    if (r.power === 'mains') return view(os, 'desktop', 'link')
  }
  const named = hostnameForm(p?.name)
  if (named !== 'unknown') return view(reported ? os : hostnameOs(p?.name), named, 'name')
  return view(os, 'unknown', 'none')
}

// What the box draws for a PC: the owner's pick when there is one; else what was measured now; else what was measured
// the last time the two were linked (`remembered`, so the icon doesn't change when the link drops); else the guess.
export function resolveDevice(auto: LinkDeviceView | null | undefined, pick: LinkIconChoice | null | undefined, remembered?: { os: LinkDeviceOs; form: LinkDeviceForm } | null): LinkDeviceView {
  const a = auto ?? UNKNOWN_DEVICE
  if (pick && pick !== 'auto') {
    const [os, form] = pick.split('-') as [LinkDeviceOs, LinkDeviceForm]
    return { os, form, icon: pick, choice: pick, from: 'picked' }
  }
  if (a.from === 'link' || a.from === 'system') return a
  if (remembered && remembered.form !== 'unknown' && remembered.os !== 'other') return view(remembered.os, remembered.form, 'link')
  return a
}

// ---- Plain words ----

const KIND: Record<LinkDeviceIcon, string> = {
  'windows-laptop': 'Windows laptop',
  'windows-desktop': 'Windows desktop',
  'mac-laptop': 'Mac laptop',
  'mac-desktop': 'Mac desktop',
  computer: 'computer'
}

// The icon's tooltip and label: "EXAMPLE-LAPTOP: Windows laptop (your choice). Click to choose its icon."
export function deviceWords(name: string, d: LinkDeviceView | null | undefined, mine: boolean): string {
  const v = d ?? UNKNOWN_DEVICE
  const who = mine ? `This PC${name ? ` (${name})` : ''}` : name || 'The other PC'
  const how = v.from === 'picked' ? ' (your choice)' : v.from === 'name' ? ' (a guess from its name)' : ''
  const kind = v.icon === 'computer' ? 'Evani.App can’t tell what kind of computer it is' : `${KIND[v.icon]}${how}`
  return `${who}: ${kind}. Click to choose its icon.`
}

// ---- Speed and response (the pill) ----

// Evani.Link reports these only while the other PC's screen is being shown here (its once-a-second summary on the
// screen stream: `kbps`, and `rtt_ms`, the best recent round trip). null: not reported.
export interface LinkSpeed {
  kbps: number | null
  rttMs: number | null
}

export interface LinkSpeedWords {
  speed: string // "1.2 Mbps" ('' when not reported)
  response: string // "Low latency" ('' when not reported)
  title: string
}

const twoFigures = (n: number): string => (n >= 100 ? String(Math.round(n / 10) * 10) : n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))

export function speedText(kbps: number | null | undefined): string {
  if (typeof kbps !== 'number' || !Number.isFinite(kbps) || kbps <= 0) return ''
  return kbps >= 1000 ? `${twoFigures(kbps / 1000)} Mbps` : `${twoFigures(kbps)} kbps`
}

export const LOW_LATENCY_MS = 30
export const HIGH_LATENCY_MS = 100
export function responseText(rttMs: number | null | undefined): string {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) return ''
  return rttMs < LOW_LATENCY_MS ? 'Low latency' : rttMs < HIGH_LATENCY_MS ? 'Medium latency' : 'High latency'
}

// null: Evani.Link reports neither now, so the box shows no readout (never a made-up number).
export function linkSpeedWords(s: LinkSpeed | null | undefined): LinkSpeedWords | null {
  const speed = speedText(s?.kbps)
  const response = responseText(s?.rttMs)
  if (!speed && !response) return null
  const parts = [
    speed ? `Speed: ${speed} arriving from the other PC` : '',
    response ? `Response: ${response.toLowerCase()} (${twoFigures(s?.rttMs as number)} ms there and back)` : ''
  ].filter(Boolean)
  return { speed, response, title: `${parts.join('. ')}. Evani.Link measures this while the other PC’s screen is shown here.` }
}

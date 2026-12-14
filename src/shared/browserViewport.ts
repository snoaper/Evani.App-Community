// The Browser tab's screen size: "Fit to panel" (the page is as big as the tab,
// a desktop browser), a phone or tablet (App Studio's device list, so both
// tabs offer the same devices), or a custom width × height, each portrait or
// landscape. Devices are emulated properly (src/main/browser.ts): the page
// gets the device's viewport, pixel ratio, touch and a mobile user agent, so
// responsive sites switch to their mobile layout. The window draws the page in
// a device frame, scaled down to fit the tab when needed.
//
// Pure: the main process, the window and the tests share it.

import { DEVICE_PRESETS, devicePreset, type DevicePreset, type Orientation } from './appStudio'

export type { Orientation }

export interface BrowserViewport {
  device: string // 'fit', 'custom' or a device preset id
  width?: number // custom: CSS pixels, portrait (turned for landscape)
  height?: number
  orientation: Orientation
}

export const FIT_VIEWPORT: BrowserViewport = { device: 'fit', orientation: 'portrait' }
export const CUSTOM_MIN = 200
export const CUSTOM_MAX = 4000

const dimension = (n: unknown): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(CUSTOM_MAX, Math.max(CUSTOM_MIN, Math.round(n))) : null

// A viewport from the window or from storage; anything unknown is "Fit to panel".
export function parseViewport(raw: unknown): BrowserViewport {
  if (!raw || typeof raw !== 'object') return { ...FIT_VIEWPORT }
  const o = raw as Record<string, unknown>
  const orientation: Orientation = o.orientation === 'landscape' ? 'landscape' : 'portrait'
  if (o.device === 'custom') {
    const width = dimension(o.width)
    const height = dimension(o.height)
    return width && height ? { device: 'custom', width, height, orientation } : { ...FIT_VIEWPORT }
  }
  if (typeof o.device === 'string' && DEVICE_PRESETS.some((d) => d.id === o.device)) return { device: o.device, orientation }
  return { ...FIT_VIEWPORT }
}

// The screen a viewport emulates, or null for "Fit to panel".
export interface EmulatedScreen {
  width: number // CSS pixels, as the page sees them (turned if landscape)
  height: number
  kind: DevicePreset['kind'] | 'custom'
  mobile: boolean // touch, a mobile user agent, mobile layout rules
  dpr: number // device pixel ratio
  orientation: Orientation
  name: string // "iPhone-size", "Custom"
}

export function emulatedScreen(v: BrowserViewport): EmulatedScreen | null {
  const turn = (w: number, h: number) => (v.orientation === 'landscape' ? { width: Math.max(w, h), height: Math.min(w, h) } : { width: Math.min(w, h), height: Math.max(w, h) })
  if (v.device === 'custom' && v.width && v.height) {
    // A plain window of that size (like DevTools' "Responsive"): no touch, desktop user agent.
    const size = v.orientation === 'landscape' ? { width: v.height, height: v.width } : { width: v.width, height: v.height }
    return { ...size, kind: 'custom', mobile: false, dpr: 1, orientation: v.orientation, name: 'Custom' }
  }
  if (!DEVICE_PRESETS.some((d) => d.id === v.device)) return null
  const d = devicePreset(v.device)
  const dpr = d.kind === 'tablet' ? 2 : d.width <= 360 ? 2 : 3
  return { ...turn(d.width, d.height), kind: d.kind, mobile: true, dpr, orientation: v.orientation, name: d.label }
}

// "iPhone-size 390×844 portrait", "Custom 1280×720", or null for "Fit to panel".
export function viewportLabel(v: BrowserViewport): string | null {
  const s = emulatedScreen(v)
  if (!s) return null
  return s.kind === 'custom' ? `Custom ${s.width}×${s.height}` : `${s.name} ${s.width}×${s.height} ${s.orientation}`
}

// The line in the orchestrator's message saying what size the page was seen at.
export function viewedAsLine(v: BrowserViewport, seen?: { width: number; height: number } | null): string {
  const s = emulatedScreen(v)
  if (!s) return seen ? `Viewed in a ${Math.round(seen.width)}×${Math.round(seen.height)} px browser window (desktop).` : 'Viewed in a desktop browser window.'
  if (s.kind === 'custom') return `Viewed at a custom size, ${s.width}×${s.height} px (desktop browser).`
  return `Viewed as ${viewportLabel(v)} (${s.kind} emulation: touch, mobile user agent, ${s.dpr}× pixel ratio).`
}

// Where the device's screen goes in the tab: centred, scaled down (never up)
// so the screen and its frame fit. Coordinates relative to the tab's area.
export const FRAME_PAD = 14 // the device frame around the screen, CSS pixels
export function fitDevice(area: { width: number; height: number }, screen: { width: number; height: number }, pad = FRAME_PAD): { x: number; y: number; width: number; height: number; scale: number } {
  const room = { width: Math.max(1, area.width - 2 * pad - 8), height: Math.max(1, area.height - 2 * pad - 8) }
  const scale = Math.min(1, room.width / screen.width, room.height / screen.height)
  const width = screen.width * scale
  const height = screen.height * scale
  return { x: (area.width - width) / 2, y: (area.height - height) / 2, width, height, scale }
}

// The device list for the picker: phones, then tablets, smallest first.
export function deviceChoices(): { phones: DevicePreset[]; tablets: DevicePreset[] } {
  const byWidth = (a: DevicePreset, b: DevicePreset) => a.width - b.width || a.height - b.height
  return {
    phones: DEVICE_PRESETS.filter((d) => d.kind === 'phone').slice().sort(byWidth),
    tablets: DEVICE_PRESETS.filter((d) => d.kind === 'tablet').slice().sort(byWidth)
  }
}

// A mobile Chrome user agent with the same Chrome version as the desktop one:
// Android phone ("Mobile") or Android tablet (no "Mobile"), as real devices send.
export function deviceUserAgent(desktop: string, kind: 'phone' | 'tablet'): string {
  const version = /Chrome\/([\d.]+)/.exec(desktop)?.[1] ?? '146.0.0.0'
  const major = version.split('.')[0]
  const device = kind === 'tablet' ? 'Linux; Android 14; Pixel Tablet' : 'Linux; Android 14; Pixel 8'
  return `Mozilla/5.0 (${device}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${kind === 'phone' ? 'Mobile ' : ''}Safari/537.36`
}

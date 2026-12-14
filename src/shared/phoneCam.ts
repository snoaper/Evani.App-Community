// Cameras and microphones for Evani.Live Stream (src/main/phoneCam.ts, LiveStreamPanel.tsx's
// Camera panel): a phone plugged in with a USB cable (its lenses, read from the phone itself:
// src/main/phoneCamCore.ts) and this PC's own webcams, the microphone to use, changeable hotkeys
// to switch them, and a short test video. What the window and the main side share.
// Pure: no Electron, no React (tests/phoneCam.test.mjs).

// ---- Source ids ----

// "phone:<serial>:<camera id>" or "phone:<serial>:<camera id>@<zoom>" (a lens of the main camera,
// reached by its zoom), "webcam:<hex of the PC camera's name>".
const SERIAL = '[A-Za-z0-9._-]{1,64}'
const PHONE_ID = new RegExp(`^phone:(${SERIAL}):(\\d{1,3})(?:@(\\d{1,2}(?:\\.\\d{1,2})?))?$`)
const WEBCAM_ID = /^webcam:([0-9a-f]{2,400})$/
const PHONE_MIC = new RegExp(`^phone:(${SERIAL})$`)

export const isPhoneSourceId = (id: unknown): id is string => typeof id === 'string' && PHONE_ID.test(id)
export const isWebcamSourceId = (id: unknown): id is string => typeof id === 'string' && WEBCAM_ID.test(id)
export const isCameraSourceId = (id: unknown): id is string => isPhoneSourceId(id) || isWebcamSourceId(id)

export interface PhoneSourceParts {
  serial: string
  cameraId: string
  zoom: number | null
}

export function phoneSourceOf(id: unknown): PhoneSourceParts | null {
  if (typeof id !== 'string') return null
  const m = PHONE_ID.exec(id)
  if (!m) return null
  return { serial: m[1], cameraId: m[2], zoom: m[3] === undefined ? null : Number(m[3]) }
}

export const phoneSourceId = (serial: string, cameraId: string, zoom: number | null): string => `phone:${serial}:${cameraId}${zoom === null ? '' : `@${Math.round(zoom * 100) / 100}`}`

const hex = (s: string) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, '0')).join('')
const unhex = (h: string) => new TextDecoder().decode(new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16))))

export const webcamSourceId = (name: string): string => `webcam:${hex(name.slice(0, 200))}`
export function webcamNameOf(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const m = WEBCAM_ID.exec(id)
  if (!m || m[1].length % 2) return null
  const name = unhex(m[1])
  return /^[^\u0000-\u001f"]{1,200}$/.test(name) ? name : null
}

// The microphone: null (the PC's default), a PC microphone's id, or "phone:<serial>".
export const phoneMicId = (serial: string): string => `phone:${serial}`
export function phoneMicSerial(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const m = PHONE_MIC.exec(id)
  return m ? m[1] : null
}

// ---- What the panel shows ----

export type PhoneState = 'ready' | 'checking' | 'unauthorized' | 'offline' | 'unsupported' | 'error'

export interface CamChoice {
  id: string // a source id (above)
  kind: 'phone' | 'webcam'
  title: string // "Main camera (1×)", "HP Display Camera"
  group: string // the phone's name, or "This PC"
  fps: number[] // the frame rates it can really do (phones: measured on the phone)
  facing?: 'back' | 'front' | 'external'
}

export interface CamControls {
  zoom: [number, number] | null // the main camera's zoom range
  ev: [number, number] | null // exposure steps (each evStep)
  evStep: number
  stabilise: boolean // video stabilisation or optical stabilisation can be turned on
  focusLock: boolean
  torch: boolean
  whiteBalance: { mode: number; label: string }[]
}

export interface PhoneEntry {
  serial: string
  name: string // "Galaxy S24 Ultra" (or the model code)
  state: PhoneState
  note: string // plain words: what is wrong, or what it can do
  summary: string[] // what it really supports, in plain words (shown under "What this phone can do")
}

export interface CamSession {
  sourceId: string
  title: string
  width: number
  height: number
  fps: number
  codec: 'h264' | 'h265'
  phoneEncodes: boolean // the phone compresses the picture (a phone camera)
  previewUrl: string | null // ws://localhost:<port>/<token>: the packets for the preview (and the test video)
  fpsNow: number
  kbpsNow: number
  note: string
}

export type TestVideoState = 'idle' | 'recording' | 'ready' | 'error'

export interface TestVideoView {
  state: TestVideoState
  seconds: number // how long it records
  left: number // while recording: seconds to go
  clipId: string | null // when ready: fetch it over the preview socket ("clip:<id>")
  note: string
}

export interface CameraView {
  adb: boolean // Android's USB tool is on this PC
  phones: PhoneEntry[]
  choices: CamChoice[]
  controls: CamControls | null // for the picked phone camera
  session: CamSession | null
  test: TestVideoView
  note: string // the one plain line at the top of the panel ("No phone is plugged in…")
  stopped?: string // the picked camera stopped, in plain words ("Another app is using this camera…"): shown with Try again
  pc?: PcCameraNote | null // this PC's own cameras on Windows (the Camera picker's plain line); null elsewhere
  clipsUrl?: string | null // the preview socket a test video is fetched from (null: not started yet)
}

// This PC's own cameras (Windows, DirectShow): what the Camera picker says beside its list.
//   looking: not listed yet; no-tool: the streaming tool that lists them isn't on this PC;
//   none: listed, and there are none; blocked: Windows' camera access is switched off; ok: listed.
export type PcCameraState = 'looking' | 'no-tool' | 'none' | 'blocked' | 'ok'
export interface PcCameraNote {
  state: PcCameraState
  note: string // '' when state is ok
}

export const PC_CAMERA_WORDS: Record<Exclude<PcCameraState, 'ok'>, string> = {
  looking: 'Looking for this computer’s cameras…',
  'no-tool': 'This computer’s cameras show here once the streaming tool is downloaded (under More, free).',
  none: 'No camera found on this computer. Plug one in or connect your phone as a camera; this list updates by itself.',
  blocked: 'Camera access is switched off in Windows, so Evani.App can’t use your cameras. Turn it on in Windows Settings › Privacy & security › Camera, including “Let desktop apps access your camera”.'
}

// The Camera picker's plain line under it on Windows (Computer Setup, LiveSetup.tsx): Windows' camera
// switch off, the picked camera in use by another app (`stopped`), or, with nothing listed, still
// looking, no streaming tool yet, or none found. null: nothing to say (the cameras are listed).
export function cameraNoteOf(camera: Pick<CameraView, 'pc'> | undefined | null, listed: number, stopped: string | null | undefined): { state: string; text: string; problem: boolean } | null {
  const pc = camera?.pc
  if (pc?.state === 'blocked') return { state: 'blocked', text: pc.note, problem: true }
  if (stopped) return { state: 'stopped', text: stopped, problem: true }
  if (!listed && pc && pc.state !== 'ok') return { state: pc.state, text: pc.note, problem: false }
  return null
}

export const EMPTY_TEST: TestVideoView = { state: 'idle', seconds: 10, left: 0, clipId: null, note: '' }
export const TEST_SECONDS = [5, 10, 20] as const

// ---- Camera settings (kept with the Live Stream settings) ----

export interface CamSettings {
  fps: 30 | 60 // asked of a phone camera; it falls back to 30 when the lens can't do 60
  quality: 'standard' | 'high' // the phone's bitrate (8 or 16 Mbit/s at 1080p)
  turn: boolean // turn the picture upside down (a phone held the other way round)
  stabilise: boolean
  zoom: number | null // a fine zoom on top of the lens (phone)
  ev: number // exposure steps
  torch: boolean
}

export const DEFAULT_CAM_SETTINGS: CamSettings = { fps: 30, quality: 'high', turn: false, stabilise: true, zoom: null, ev: 0, torch: false }

export function cleanCamSettings(raw: unknown, base: CamSettings = DEFAULT_CAM_SETTINGS): CamSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: CamSettings = { ...base }
  if (r.fps === 30 || r.fps === 60) out.fps = r.fps
  if (r.quality === 'standard' || r.quality === 'high') out.quality = r.quality
  if (typeof r.turn === 'boolean') out.turn = r.turn
  if (typeof r.stabilise === 'boolean') out.stabilise = r.stabilise
  if (r.zoom === null || (typeof r.zoom === 'number' && Number.isFinite(r.zoom) && r.zoom > 0 && r.zoom <= 100)) out.zoom = r.zoom as number | null
  if (typeof r.ev === 'number' && Number.isFinite(r.ev)) out.ev = Math.round(Math.max(-40, Math.min(40, r.ev)))
  if (typeof r.torch === 'boolean') out.torch = r.torch
  return out
}

export const kbpsFor = (s: CamSettings, height: number, fps: number): number => {
  const base = height >= 1080 ? (s.quality === 'high' ? 16000 : 8000) : s.quality === 'high' ? 8000 : 4000
  return fps >= 50 ? Math.round(base * 1.5) : base
}

// ---- Hotkeys ----
//
// An action ("cam:<source id>", "mic:<mic id or default>", "mic:mute", "test") and its key: a
// letter, digit or F-key with Ctrl or Alt (Shift may be added; F-keys may stand alone), so typing
// never fires one. They work while Evani.App is the active window.

export type HotkeyMap = Record<string, string>

export const MIC_DEFAULT_ACTION = 'mic:default'
export const MIC_MUTE_ACTION = 'mic:mute'
export const TEST_ACTION = 'test'

const MODS = ['Ctrl', 'Alt', 'Shift'] as const
const KEY = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|[-=[\];',./`\\])$/
const ACTION = /^(?:cam:.{1,460}|mic:.{1,420}|test)$/

export function normalizeCombo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length || parts.length > 4) return null
  const key = parts[parts.length - 1]
  const mods = new Set(parts.slice(0, -1).map((m) => (m.toLowerCase() === 'control' ? 'Ctrl' : m[0].toUpperCase() + m.slice(1).toLowerCase())))
  if ([...mods].some((m) => !(MODS as readonly string[]).includes(m))) return null
  const k = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1)
  if (!KEY.test(k)) return null
  // Shift alone only types a capital: it needs Ctrl or Alt too (an F-key may stand alone).
  if (!mods.has('Ctrl') && !mods.has('Alt') && !/^F\d/.test(k)) return null
  return [...MODS.filter((m) => mods.has(m)), k].join('+')
}

// The combo a keydown makes (null for a lone modifier or a key we don't offer).
export function comboOfKey(e: { key: string; code?: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey?: boolean }): string | null {
  if (e.metaKey) return null
  let k: string
  if (e.code && /^Key[A-Z]$/.test(e.code)) k = e.code.slice(3)
  else if (e.code && /^Digit\d$/.test(e.code)) k = e.code.slice(5)
  else if (/^F\d{1,2}$/.test(e.key)) k = e.key
  else if (e.key === ' ') k = 'Space'
  else if (/^Arrow(Up|Down|Left|Right)$/.test(e.key)) k = e.key.slice(5)
  else if (['Home', 'End', 'PageUp', 'PageDown', 'Insert'].includes(e.key)) k = e.key
  else if (e.key.length === 1) k = e.key.toUpperCase()
  else return null
  const mods = [e.ctrlKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : ''].filter(Boolean)
  return normalizeCombo([...mods, k].join('+'))
}

export function cleanHotkeys(raw: unknown): HotkeyMap {
  const out: HotkeyMap = {}
  if (!raw || typeof raw !== 'object') return out
  const used = new Set<string>()
  for (const [action, combo] of Object.entries(raw as Record<string, unknown>).slice(0, 60)) {
    const c = normalizeCombo(combo)
    if (!ACTION.test(action) || !c || used.has(c)) continue
    used.add(c)
    out[action] = c
  }
  return out
}

// Keys Windows or Evani.App already use: refused, so a hotkey never fights them.
const RESERVED = new Set(['Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+A', 'Ctrl+S', 'Ctrl+F', 'Ctrl+W', 'Ctrl+R', 'Ctrl+N', 'Ctrl+T', 'Ctrl+P', 'Alt+F4', 'Ctrl+F4', 'Alt+Space', 'Ctrl+Shift+I', 'F5', 'F11', 'F12', 'Alt+Left', 'Alt+Right'])

export type HotkeyResult = { ok: true; map: HotkeyMap } | { ok: false; error: string }

// Set (or clear, with combo null) the key for one action. A key already used by another action is
// refused with its name, so two actions never share a key.
export function setHotkey(map: HotkeyMap, action: string, combo: string | null, nameOf: (action: string) => string): HotkeyResult {
  if (!ACTION.test(action)) return { ok: false, error: 'That isn’t something a hotkey can do.' }
  const next = { ...map }
  if (combo === null) {
    delete next[action]
    return { ok: true, map: next }
  }
  const c = normalizeCombo(combo)
  if (!c) return { ok: false, error: 'Use a letter, number or F-key together with Ctrl or Alt (an F-key can be used alone).' }
  if (RESERVED.has(c)) return { ok: false, error: `${c} is already used by Windows or Evani.App. Pick another key.` }
  const clash = Object.entries(next).find(([a, k]) => k === c && a !== action)
  if (clash) return { ok: false, error: `${c} is already the key for “${nameOf(clash[0])}”. Clear that one first, or pick another key.` }
  next[action] = c
  return { ok: true, map: next }
}

// Which action a key press fires, if any.
export const actionForCombo = (map: HotkeyMap, combo: string | null): string | null => (combo ? (Object.entries(map).find(([, k]) => k === combo)?.[0] ?? null) : null)

// ---- Plain words ----

export const NO_ADB_NOTE = 'To use a phone’s camera, Evani.App needs Android’s USB tool (adb), and it isn’t on this PC. Your PC’s own cameras still work.'
export const NO_PHONE_NOTE = 'No phone is plugged in. Plug an Android phone in with a USB cable and turn on USB debugging (in the phone’s Developer options) to use its camera.'
export const UNAUTHORIZED_NOTE = 'Your phone is asking to allow USB debugging: unlock it and tap Allow.'
export const OFFLINE_NOTE = 'Your phone is plugged in but not answering yet. Unplug it and plug it in again.'
export const OLD_ANDROID_NOTE = 'This phone’s Android is too old for its camera to be used here (it needs Android 12 or later).'

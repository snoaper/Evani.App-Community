// The Evani.live page's Cameras and Mics lists (LiveDevices.tsx): one row per camera or microphone,
// with its shortcut ("Set"), whether it is the one in use ("Use"), and "missing" for one that is
// unplugged but still has a shortcut (or is the one picked), so the shortcut is kept for when it is
// back. Shortcuts and the picks are saved against each device's own id (src/shared/phoneCam.ts:
// "cam:<source id>", "mic:<mic id>", "mic:default"), so they survive a restart.
//
// While the project is live its camera and microphone shortcuts work from any app (main registers
// them, src/main/liveStream.ts syncSceneKeys; deviceKeyWant below says which); never while a text
// box in Evani.App has the keyboard. Pure: no Electron, no React (tests/liveDevices.test.mjs).

import { MIC_DEFAULT_ACTION, MIC_MUTE_ACTION, TEST_ACTION, phoneMicSerial, phoneSourceOf, webcamNameOf, type HotkeyMap } from './phoneCam'
import { hiddenCameraIds, hiddenCameraName, type HiddenCamera } from './liveHiddenCameras'

export interface DeviceRow {
  action: string // the hotkey action: "cam:<id>", "mic:<id>" or "mic:default"
  id: string | null // the device's id (null: this PC's default microphone)
  name: string
  group: string // "This PC", a phone's name; "" for none
  key: string | null // its shortcut
  active: boolean // the one in use
  missing: boolean // unplugged: kept for its shortcut (or because it is the one picked)
}

const named = (names: Record<string, string> | undefined, action: string): string | null => {
  const n = names?.[action]
  return typeof n === 'string' && n.trim() ? n.trim().slice(0, 200) : null
}

// A camera that isn't plugged in: its name from the id (a webcam's id is its name), or the name
// saved when its shortcut was set, else plain words.
export function missingCameraName(id: string, names?: Record<string, string>): string {
  return named(names, `cam:${id}`) ?? webcamNameOf(id) ?? (phoneSourceOf(id) ? 'A phone camera' : 'A camera')
}

export function missingMicName(id: string, names?: Record<string, string>): string {
  return named(names, `mic:${id}`) ?? (phoneMicSerial(id) ? 'A phone’s microphone' : 'A microphone')
}

export function cameraRows(o: {
  choices: ReadonlyArray<{ id: string; title: string; group: string; kind?: string }>
  activeId: string | null // the camera in use (the camera spot's, when it is on)
  hotkeys: HotkeyMap
  names?: Record<string, string>
  hidden?: ReadonlyArray<HiddenCamera> // the cameras left out of the list (liveHiddenCameras.ts); the one in use always shows
}): DeviceRow[] {
  const hiddenIds = hiddenCameraIds(o.choices, o.hidden)
  const rows: DeviceRow[] = o.choices.filter((c) => !hiddenIds.has(c.id) || c.id === o.activeId).map((c) => ({ action: `cam:${c.id}`, id: c.id, name: c.title, group: c.group, key: o.hotkeys[`cam:${c.id}`] ?? null, active: c.id === o.activeId, missing: false }))
  // (a hidden camera is still "here": it must not come back as a "missing" row for its shortcut)
  const here = new Set(o.choices.map((c) => c.id))
  const gone = new Set<string>()
  for (const a of Object.keys(o.hotkeys)) if (a.startsWith('cam:') && !here.has(a.slice(4))) gone.add(a.slice(4))
  if (o.activeId && !here.has(o.activeId)) gone.add(o.activeId)
  // an unplugged hidden camera that kept its shortcut stays out of the list too (unless it is the one in use)
  for (const id of [...gone]) if (id !== o.activeId && hiddenCameraName(missingCameraName(id, o.names), o.hidden)) gone.delete(id)
  for (const id of gone) rows.push({ action: `cam:${id}`, id, name: missingCameraName(id, o.names), group: '', key: o.hotkeys[`cam:${id}`] ?? null, active: id === o.activeId, missing: true })
  return rows
}

export function micRows(o: {
  mics: ReadonlyArray<{ id: string; name: string }>
  on: boolean // the microphone is on
  micId: string | null // null: the default
  hotkeys: HotkeyMap
  names?: Record<string, string>
}): DeviceRow[] {
  const here = new Set(o.mics.map((m) => m.id))
  const usesMissing = o.on && !!o.micId && !here.has(o.micId)
  const rows: DeviceRow[] = [
    { action: MIC_DEFAULT_ACTION, id: null, name: 'This PC’s default microphone', group: '', key: o.hotkeys[MIC_DEFAULT_ACTION] ?? null, active: o.on && !o.micId, missing: false },
    ...o.mics.map((m) => ({ action: `mic:${m.id}`, id: m.id, name: m.name, group: '', key: o.hotkeys[`mic:${m.id}`] ?? null, active: o.on && o.micId === m.id, missing: false }))
  ]
  const gone = new Set<string>()
  for (const a of Object.keys(o.hotkeys)) if (isMicSwitchAction(a) && a !== MIC_DEFAULT_ACTION && !here.has(a.slice(4))) gone.add(a.slice(4))
  if (usesMissing) gone.add(o.micId as string)
  for (const id of gone) rows.push({ action: `mic:${id}`, id, name: missingMicName(id, o.names), group: '', key: o.hotkeys[`mic:${id}`] ?? null, active: o.on && o.micId === id, missing: true })
  return rows
}

// Switching a microphone (never muting it: "mic:mute" is the on/off key).
export const isMicSwitchAction = (a: string): boolean => a.startsWith('mic:') && a !== MIC_MUTE_ACTION
export const isDeviceSwitchAction = (a: string): boolean => (a.startsWith('cam:') && a.length > 4) || (isMicSwitchAction(a) && a.length > 4)

// The other shortcuts from before the single page (microphone on or off, the test video): shown
// only while they still have a key, so they can be cleared.
export const otherKeyRows = (hotkeys: HotkeyMap): { action: string; name: string; key: string }[] =>
  [
    { action: MIC_MUTE_ACTION, name: 'Microphone on or off' },
    { action: TEST_ACTION, name: 'Make a test video' }
  ].flatMap((r) => (hotkeys[r.action] ? [{ ...r, key: hotkeys[r.action] }] : []))

// The camera and microphone keys main takes from Windows: only while this project is live, and not
// while a key is being set (held). Each key once; a key a scene uses stays the scene's.
export function deviceKeyWant(o: { live: boolean; held: boolean; hotkeys: HotkeyMap; sceneKeys: ReadonlyArray<string>; names?: (action: string) => string; skip?: (action: string) => boolean }): { action: string; hotkey: string; name: string }[] {
  if (!o.live || o.held) return []
  const scene = new Set(o.sceneKeys)
  const seen = new Set<string>()
  const out: { action: string; hotkey: string; name: string }[] = []
  for (const [action, hotkey] of Object.entries(o.hotkeys)) {
    // (skip: a hidden camera's key isn't taken from Windows; it stays saved for when it is unhidden)
    if (!isDeviceSwitchAction(action) || !hotkey || scene.has(hotkey) || seen.has(hotkey) || o.skip?.(action)) continue
    seen.add(hotkey)
    out.push({ action, hotkey, name: o.names?.(action) ?? action })
  }
  return out
}

// Is the keyboard in a place where typing goes (a text box, a text area, an editable part)? Then
// Evani.App ignores the shortcuts, so typing never switches a camera.
export function isTypingTarget(el: { tagName?: string; type?: string; isContentEditable?: boolean; readOnly?: boolean; disabled?: boolean } | null | undefined): boolean {
  if (!el) return false
  if (el.isContentEditable) return true
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled
  if (tag !== 'INPUT') return false
  const t = (el.type ?? 'text').toLowerCase()
  return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file', 'image', 'hidden'].includes(t) && !el.readOnly && !el.disabled
}

// The words for a device key another app holds.
export const deviceKeyTakenWords = (accel: string, name: string): string => `${accel} is in use by another app, so it can’t switch to “${name}” from other apps. Close that app or give it another shortcut.`

// Set's own refusal words, for the keys the page offers (phoneCam.ts setHotkey has the rest).
export const SET_KEY_HELP = 'Press a key with Ctrl or Alt (an F-key can be used alone). Esc cancels.'

// The one line about where Evani.live's shortcuts (cameras, mics and scenes) work, shown once on the
// page under Cameras and Mics. Scene keys also work from other apps while Evani.live is open.
export function shortcutHint(live: boolean): string {
  return live ? 'Shortcuts for cameras, mics and scenes work from any app while you’re live (not while you type in Evani.App).' : 'Shortcuts for cameras, mics and scenes work here now; once you’re live, from any app (scene keys already do while Evani.live is open).'
}

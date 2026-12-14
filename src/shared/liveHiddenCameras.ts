// Evani.live's "Hide" for cameras (owner 2026-11-20: "add a filter here that is persistent so i can turn
// some cameras off that i will simply never use, should be persistent even when the camera disappears
// and comes back"). A hidden camera leaves the Cameras list, the side panel's deck and the camera
// shortcuts, and stays hidden across unplugging, a phone reconnecting and a restart.
//
// Why not the camera's source id: a phone's id is its adb serial and Android camera number, a USB
// reconnect or another cable can change them, and a PC webcam's id changes with a driver's name. So the
// saved set is keyed on what the owner sees: the device the camera is on (the phone's name, "This PC")
// plus the camera's own label ("Back camera (closer)"). Two cameras with the same device and label are
// told apart by their place among those (the first has none, the second is 2, …), in list order.
//
// The hide is only a filter: the camera's shortcut and its side-panel tick stay saved under its source
// id, so Unhide brings it back exactly as it was. Pure: no Electron, no React (tests/liveHiddenCameras.test.mjs).

export interface HiddenCamera {
  group: string // the device it is on: a phone's name, "This PC"
  title: string // the camera's label
  n?: number // its place among cameras with the same group and title: 2, 3 … (the first has none)
}

export const HIDDEN_CAMERAS_MAX = 64
const PLACE_MAX = 9

interface Cam {
  id: string
  title: string
  group: string
}

const clip = (s: string) => s.replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
// Names compare without case or spacing differences ("galaxy s21" is "Galaxy S21").
const norm = (s: string) => clip(s).toLowerCase()

// The saved entry's own key, for comparing: "this device, this label, this place".
export const hiddenKey = (h: HiddenCamera): string => `${norm(h.group)}\u0000${norm(h.title)}\u0000${h.n && h.n > 1 ? h.n : 1}`

// Saved settings from anywhere (a file, the window), cleaned. Anything that isn't a list of
// {group, title, n?} gives an empty list, so settings saved before this existed load as "nothing hidden".
export function cleanHiddenCameras(raw: unknown): HiddenCamera[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: HiddenCamera[] = []
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue
    const r = e as Record<string, unknown>
    const title = typeof r.title === 'string' ? clip(r.title) : ''
    if (!title) continue
    const group = typeof r.group === 'string' ? clip(r.group) : ''
    const h: HiddenCamera = { group, title }
    if (typeof r.n === 'number' && Number.isInteger(r.n) && r.n >= 2 && r.n <= PLACE_MAX) h.n = r.n
    const k = hiddenKey(h)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(h)
    if (out.length >= HIDDEN_CAMERAS_MAX) break
  }
  return out
}

// Every camera now present with its identity (its place among same-named ones, in list order).
export function identify<T extends Cam>(choices: ReadonlyArray<T>): (T & { hidden: HiddenCamera })[] {
  const count = new Map<string, number>()
  return choices.map((c) => {
    const base = `${norm(c.group)}\u0000${norm(c.title)}`
    const n = (count.get(base) ?? 0) + 1
    count.set(base, n)
    const hidden: HiddenCamera = { group: clip(c.group), title: clip(c.title) }
    if (n > 1) hidden.n = Math.min(n, PLACE_MAX)
    return { ...c, hidden }
  })
}

// The source ids of the cameras present now that are hidden.
export function hiddenCameraIds(choices: ReadonlyArray<Cam>, hidden: ReadonlyArray<HiddenCamera> | undefined): Set<string> {
  if (!hidden?.length) return new Set()
  const keys = new Set(hidden.map(hiddenKey))
  return new Set(identify(choices).filter((c) => keys.has(hiddenKey(c.hidden))).map((c) => c.id))
}

// The cameras to show: every one not hidden, plus `keepId` (the one in use always shows).
export function visibleCameras<T extends Cam>(choices: ReadonlyArray<T>, hidden: ReadonlyArray<HiddenCamera> | undefined, keepId?: string | null): T[] {
  const gone = hiddenCameraIds(choices, hidden)
  return choices.filter((c) => !gone.has(c.id) || c.id === keepId)
}

// Hide or unhide one camera (its identity: identify()).
export function setHiddenCamera(hidden: ReadonlyArray<HiddenCamera> | undefined, cam: HiddenCamera, hide: boolean): HiddenCamera[] {
  const k = hiddenKey(cam)
  const rest = (hidden ?? []).filter((h) => hiddenKey(h) !== k)
  return cleanHiddenCameras(hide ? [...rest, cam] : rest)
}

// The "Hidden cameras" section: every saved entry, with the camera now plugged in for it (null: not
// plugged in right now; it is still hidden for when it is back).
export function hiddenEntries<T extends Cam>(choices: ReadonlyArray<T>, hidden: ReadonlyArray<HiddenCamera> | undefined): { entry: HiddenCamera; camera: T | null }[] {
  const present = new Map(identify(choices).map((c) => [hiddenKey(c.hidden), c as T]))
  return cleanHiddenCameras(hidden).map((entry) => ({ entry, camera: present.get(hiddenKey(entry)) ?? null }))
}

// The camera to use when the one in use gets hidden: the next visible one after it in the list
// (wrapping), never the hidden one; null when there is none.
export function nextVisibleCamera<T extends Cam>(choices: ReadonlyArray<T>, hidden: ReadonlyArray<HiddenCamera> | undefined, fromId: string | null): T | null {
  const gone = hiddenCameraIds(choices, hidden)
  const at = fromId ? choices.findIndex((c) => c.id === fromId) : -1
  for (let i = 1; i <= choices.length; i++) {
    const c = choices[(at + i + choices.length) % choices.length]
    if (c && c.id !== fromId && !gone.has(c.id)) return c
  }
  return null
}

// An unplugged camera that only still has a shortcut shows with the name saved when the shortcut was
// set ("Back camera (closer) on Galaxy S21", a webcam's own name). Is that name a hidden camera's?
export function hiddenCameraName(name: string, hidden: ReadonlyArray<HiddenCamera> | undefined): boolean {
  if (!hidden?.length) return false
  const n = norm(name)
  return hidden.some((h) => (!h.n || h.n === 1) && (n === norm(h.title) || n === norm(`${h.title} on ${h.group}`)))
}

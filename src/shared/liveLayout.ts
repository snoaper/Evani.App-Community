// Evani.Live Stream's screen layout: where the shared screen, a camera and the banner sit on the
// stream's picture, the screen's optional 3D tilt, and the scenes that keep a layout each.
// Pure: no Electron, no React (tests/liveLayout.test.mjs). The tab (LiveLayoutPanel.tsx) edits it,
// src/main/liveStream.ts saves it per scene and turns it into the ffmpeg commands
// (src/main/liveStreamCore.ts), and the same geometry draws the tab's preview, so what the
// preview shows is where the stream puts it.
//
// Every place is kept as fractions of the stream's picture (0..1), so 720p and 1080p match.
// A layout with no camera, no banner and no tilt is "classic": the stream is built exactly as it
// always was (one picture, fitted to the whole frame).

export interface LayoutBox {
  x: number
  y: number
  w: number
  h: number
}

export type BannerDock = 'bottom' | 'top' | 'left' | 'right' | 'free'
export const BANNER_DOCKS: readonly BannerDock[] = ['bottom', 'top', 'left', 'right', 'free']
export const DOCK_LABEL: Record<BannerDock, string> = { bottom: 'Bottom', top: 'Top', left: 'Left side', right: 'Right side', free: 'Anywhere' }

// The three layers that stack on the stream's picture. `order` runs from the back to the front;
// the default is the camera at the back, the shared screen over it (only the screen's own pixels:
// everything around it is see-through, so the camera shows), and the banner on top.
export type LayerId = 'camera' | 'screen' | 'banner'
export const LAYER_IDS: readonly LayerId[] = ['camera', 'screen', 'banner']
export const DEFAULT_ORDER: readonly LayerId[] = ['camera', 'screen', 'banner']
export const LAYER_LABEL: Record<LayerId, string> = { camera: 'Camera', screen: 'Screen share', banner: 'Banner' }

export interface LiveLayout {
  order: LayerId[] // back to front
  screen: {
    box: LayoutBox | null // null: the space the banner leaves (or the whole picture)
    tilt: { on: boolean; deg: number } // a fixed, slight 3D turn; off is today's flat picture
  }
  camera: {
    on: boolean
    sourceId: string | null // a camera (src/shared/phoneCam.ts) shown over the screen
    box: LayoutBox
  }
  banner: {
    on: boolean
    templateId: string | null
    dock: BannerDock
    size: number // a docked strip's thickness: of the picture's height (top, bottom) or width (sides)
    box: LayoutBox // where it sits when free
    makeRoom: boolean // a docked banner pushes the screen aside instead of covering it
  }
  background: string // behind the screen when it doesn't fill the picture: #rrggbb
}

export const TILT_MIN = -20
export const TILT_MAX = 20
export const TILT_DEFAULT = 8
export const BANNER_SIZE_MIN = 0.04
export const BANNER_SIZE_MAX = 0.5
export const BANNER_SIZE_DEFAULT = 0.13 // about 140 px of a 1080p picture
const BOX_MIN = 0.05

export const DEFAULT_LAYOUT: LiveLayout = {
  order: [...DEFAULT_ORDER],
  screen: { box: null, tilt: { on: false, deg: TILT_DEFAULT } },
  camera: { on: false, sourceId: null, box: { x: 0.02, y: 0.22, w: 0.24, h: 0.44 } },
  banner: { on: false, templateId: null, dock: 'bottom', size: BANNER_SIZE_DEFAULT, box: { x: 0.05, y: 0.8, w: 0.9, h: 0.13 }, makeRoom: true },
  background: '#0d1017'
}

// Turning the camera on shows it (owner, 2026-11-07: "see it in the layout window"): a camera behind
// the shared screen moves to just in front of it, and a camera still in its first, never-moved spot
// (DEFAULT_LAYOUT's, which the full screen covers) goes to a picture-in-picture corner, top right,
// clear of the banner along the bottom. A spot the user placed, and a camera already on, stay as
// they are; saved layouts are never changed until the camera is turned on.
export const CAMERA_CORNER_BOX: LayoutBox = { x: 0.74, y: 0.04, w: 0.24, h: 0.24 }
const sameBox = (a: LayoutBox, b: LayoutBox) => Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4 && Math.abs(a.w - b.w) < 1e-4 && Math.abs(a.h - b.h) < 1e-4
export function cameraTurnedOn(before: LiveLayout, next: LiveLayout): LiveLayout {
  if (before.camera.on || !next.camera.on) return next
  let order = next.order
  const cam = order.indexOf('camera')
  const screen = order.indexOf('screen')
  if (cam >= 0 && screen >= 0 && cam < screen) {
    order = order.filter((id) => id !== 'camera')
    order.splice(order.indexOf('screen') + 1, 0, 'camera')
  }
  const box = sameBox(next.camera.box, DEFAULT_LAYOUT.camera.box) ? { ...CAMERA_CORNER_BOX } : next.camera.box
  return { ...next, order, camera: { ...next.camera, box } }
}

const num = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
const round4 = (n: number) => Math.round(n * 10000) / 10000
const HEX = /^#[0-9a-fA-F]{6}$/

// A box from anywhere, kept on the picture and never smaller than a sliver.
export function cleanBox(raw: unknown, base: LayoutBox): LayoutBox {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const w = num(r.w, BOX_MIN, 1, base.w)
  const h = num(r.h, BOX_MIN, 1, base.h)
  return { x: round4(num(r.x, 0, 1 - w, Math.min(base.x, 1 - w))), y: round4(num(r.y, 0, 1 - h, Math.min(base.y, 1 - h))), w: round4(w), h: round4(h) }
}

// A stacking order from anywhere: known layers once each, in the order given; any left out keep
// their place from `base` at the front. No order at all (an older saved file): `base`.
export function cleanOrder(raw: unknown, base: readonly LayerId[] = DEFAULT_ORDER): LayerId[] {
  const fallback = [...base]
  if (!Array.isArray(raw)) return fallback
  const out: LayerId[] = []
  for (const v of raw) if (LAYER_IDS.includes(v as LayerId) && !out.includes(v as LayerId)) out.push(v as LayerId)
  if (!out.length) return fallback
  for (const v of base) if (!out.includes(v)) out.push(v)
  return out
}

// The list shows the front layer first. Moves a layer to a place in that list (0 = the front).
export function moveInList(order: readonly LayerId[], id: LayerId, toIndex: number): LayerId[] {
  const front = [...order].reverse()
  const from = front.indexOf(id)
  if (from < 0) return [...order]
  front.splice(from, 1)
  front.splice(Math.max(0, Math.min(front.length, toIndex)), 0, id)
  return front.reverse()
}

// A layout from anywhere (a saved file, the window), cleaned: anything unknown keeps the value it
// had (or the default).
export function cleanLayout(raw: unknown, base: LiveLayout = DEFAULT_LAYOUT): LiveLayout {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
  const sc = r.screen && typeof r.screen === 'object' ? r.screen : {}
  const cam = r.camera && typeof r.camera === 'object' ? r.camera : {}
  const ban = r.banner && typeof r.banner === 'object' ? r.banner : {}
  const tilt = sc.tilt && typeof sc.tilt === 'object' ? sc.tilt : {}
  const screenBox = sc.box === null ? null : sc.box !== undefined ? cleanBox(sc.box, base.screen.box ?? { x: 0, y: 0, w: 1, h: 1 }) : base.screen.box
  return {
    order: cleanOrder(r.order, base.order ?? DEFAULT_ORDER),
    screen: {
      box: screenBox,
      tilt: { on: typeof tilt.on === 'boolean' ? tilt.on : base.screen.tilt.on, deg: Math.round(num(tilt.deg, TILT_MIN, TILT_MAX, base.screen.tilt.deg) * 10) / 10 }
    },
    camera: {
      on: typeof cam.on === 'boolean' ? cam.on : base.camera.on,
      sourceId: cam.sourceId === null ? null : typeof cam.sourceId === 'string' && cam.sourceId.length <= 400 ? cam.sourceId : base.camera.sourceId,
      box: cam.box !== undefined ? cleanBox(cam.box, base.camera.box) : base.camera.box
    },
    banner: {
      on: typeof ban.on === 'boolean' ? ban.on : base.banner.on,
      templateId: ban.templateId === null ? null : typeof ban.templateId === 'string' && /^[a-z0-9][a-z0-9-]{1,39}$/.test(ban.templateId) ? ban.templateId : base.banner.templateId,
      dock: BANNER_DOCKS.includes(ban.dock) ? ban.dock : base.banner.dock,
      size: round4(num(ban.size, BANNER_SIZE_MIN, BANNER_SIZE_MAX, base.banner.size)),
      box: ban.box !== undefined ? cleanBox(ban.box, base.banner.box) : base.banner.box,
      makeRoom: typeof ban.makeRoom === 'boolean' ? ban.makeRoom : base.banner.makeRoom
    },
    background: typeof r.background === 'string' && HEX.test(r.background) ? r.background.toLowerCase() : base.background
  }
}

// Nothing new on screen: the stream is built exactly as before layouts existed.
export function isClassicLayout(l: LiveLayout): boolean {
  const full = !l.screen.box || (l.screen.box.x <= 0.0001 && l.screen.box.y <= 0.0001 && l.screen.box.w >= 0.9999 && l.screen.box.h >= 0.9999)
  return !l.camera.on && !l.banner.on && !l.screen.tilt.on && full
}

// What the stream's picture is built from. What to share (a screen, a window) and the camera are
// independent: with something shared the camera sits in its spot with it; with nothing shared, the
// camera spot's camera fills the picture on its own.
export function mainPictureOf(shareId: string | null, l: LiveLayout): string | null {
  if (shareId) return shareId
  return l.camera.on && l.camera.sourceId ? l.camera.sourceId : null
}

// The camera spot's camera while something else is the picture (one camera is never shown twice).
export function spotCameraOf(l: LiveLayout, main: string | null, isCamera: (id: string) => boolean, available: (id: string) => boolean = () => true): string | null {
  const id = l.camera.sourceId
  if (!l.camera.on || !id || !isCamera(id) || !available(id)) return null
  if (main && isCamera(main)) return null
  return id
}

// At go-live: which layers' relays to make. Every scene counts, not just the one on show, so
// switching scenes or turning the camera or the banner on while live shows them at once instead of
// waiting for the next stream. A layer's first size comes from the scene on show when it uses that
// layer, else from another scene. A configured banner can start hidden and keeps its relay so it
// can be shown at once. The banner keeps its size for the stream; the camera spot and the screen
// are whole-picture layers. The screen is see-through when a camera or banner may be stacked with it.
export interface RelayPlan {
  camera: { layout: LiveLayout; sourceId: string; on: boolean } | null
  banner: { layout: LiveLayout; on: boolean } | null
  screenLayer: boolean
}
export function relayPlan(o: { current: LiveLayout; scenes: readonly LiveLayout[]; main: string | null; isCamera: (id: string) => boolean; available?: (id: string) => boolean }): RelayPlan {
  const ok = o.available ?? (() => true)
  const camOf = (l: LiveLayout) => spotCameraOf(l, null, o.isCamera, ok)
  const camLayout = camOf(o.current) ? o.current : (o.scenes.find((l) => camOf(l)) ?? null)
  const camera = camLayout ? { layout: camLayout, sourceId: camOf(camLayout) as string, on: !!spotCameraOf(o.current, o.main, o.isCamera, ok) } : null
  const banLayout = o.current.banner.on || o.current.banner.templateId
    ? o.current
    : o.scenes.find((l) => l.banner.on) ?? o.scenes.find((l) => l.banner.templateId)
  const readyBanner = banLayout && (banLayout.banner.on ? banLayout : { ...banLayout, banner: { ...banLayout.banner, on: true } })
  const banner = readyBanner ? { layout: readyBanner, on: o.current.banner.on } : null
  return { camera, banner, screenLayer: usesLayers(o.current) || !!camera || !!banner }
}

// With a camera or a banner the stream is built in layers (the screen is its own see-through
// picture); without them the classic one picture (the screen drawn on its background) is used.
export function usesLayers(l: LiveLayout): boolean {
  return !isClassicLayout(l) && (l.camera.on || l.banner.on)
}

// ---- Scenes: a whole setup each, one picked ----
//
// A scene keeps the layout (the camera spot and its camera, on or off; the banner, on or off, and its
// template; the places, the tilt and the layer order) and what is shared with it, so picking a scene
// (its button, or its hotkey from anywhere while the Live Stream tab is open or live) brings the
// whole setup back at once. Older saved scenes have no `share` (picking one keeps what is shared) and
// no `hotkey` (they get the first free Ctrl+Alt+1…9).

export interface LiveScene {
  id: string
  name: string
  layout: LiveLayout
  share: string | null // the screen or window shared with this scene; null: whatever is shared stays
  hotkey: string | null // e.g. "Ctrl+Alt+1"; null: none
}

export const SCENES_MAX = 9
export const SCENE_NAME_MAX = 40
export const DEFAULT_SCENE_ID = 'main'
export const defaultScenes = (): LiveScene[] => [{ id: DEFAULT_SCENE_ID, name: 'Main', layout: cleanLayout({}), share: null, hotkey: sceneKeyDefault(1) }]

// The default keys: Ctrl+Alt+1…9. Not plain Ctrl+1…9, which browsers and many apps use to switch
// tabs, so a scene key would be taken from them (or they from it) mid-stream.
export const sceneKeyDefault = (n: number): string => `Ctrl+Alt+${n}`
export const sceneAction = (id: string): string => `scene:${id}`

const SCENE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
// Only a screen, a window or the test picture is "shared"; a camera lives in the layout's camera spot.
const SHARE_ID = /^(screen|window):\d{1,20}$|^test:bars$/
export const isShareId = (id: unknown): id is string => typeof id === 'string' && SHARE_ID.test(id)
export const cleanSceneName = (raw: unknown): string => String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SCENE_NAME_MAX)

// A key from anywhere ("ctrl + alt + 2"), tidied ("Ctrl+Alt+2"), or null when it isn't one a scene
// can use: a letter, digit, F-key or one of a few others, with Ctrl or Alt (an F-key alone is fine).
export function cleanSceneKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length || parts.length > 4) return null
  const keyRaw = parts[parts.length - 1]
  const key = /^[a-z0-9]$/i.test(keyRaw) ? keyRaw.toUpperCase() : /^f([1-9]|1[0-9]|2[0-4])$/i.test(keyRaw) ? keyRaw.toUpperCase() : null
  if (!key) return null
  const mods = new Set<string>()
  for (const m of parts.slice(0, -1)) {
    const t = m.toLowerCase()
    if (t === 'ctrl' || t === 'control') mods.add('Ctrl')
    else if (t === 'alt') mods.add('Alt')
    else if (t === 'shift') mods.add('Shift')
    else return null
  }
  if (!mods.has('Ctrl') && !mods.has('Alt') && !/^F\d/.test(key)) return null
  return [...['Ctrl', 'Alt', 'Shift'].filter((m) => mods.has(m)), key].join('+')
}

// The first Ctrl+Alt+1…9 that nobody uses yet (null: all nine are taken).
export function freeSceneKey(scenes: readonly Pick<LiveScene, 'hotkey'>[], taken: Iterable<string> = []): string | null {
  const used = new Set<string>([...taken, ...scenes.map((s) => s.hotkey ?? '')])
  for (let n = 1; n <= 9; n++) if (!used.has(sceneKeyDefault(n))) return sceneKeyDefault(n)
  return null
}

// `taken`: keys used by something else (the camera and microphone hotkeys), so a default never
// clashes with them.
export function cleanScenes(raw: unknown, taken: Iterable<string> = []): LiveScene[] {
  const out: LiveScene[] = []
  const pending: number[] = [] // scenes from before hotkeys: given a default once all keys are known
  const others = new Set(taken)
  for (const s of Array.isArray(raw) ? raw : []) {
    if (out.length >= SCENES_MAX) break
    if (!s || typeof s !== 'object' || !SCENE_ID.test(s.id) || out.some((x) => x.id === s.id)) continue
    let hotkey = s.hotkey === undefined ? null : cleanSceneKey(s.hotkey)
    if (hotkey && (others.has(hotkey) || out.some((x) => x.hotkey === hotkey))) hotkey = null
    if (s.hotkey === undefined) pending.push(out.length)
    out.push({ id: s.id, name: cleanSceneName(s.name) || 'Scene', layout: cleanLayout(s.layout), share: isShareId(s.share) ? s.share : null, hotkey })
  }
  for (const i of pending) out[i].hotkey = freeSceneKey(out, others)
  if (!out.length) {
    const first = defaultScenes()[0]
    first.hotkey = freeSceneKey([], others)
    return [first]
  }
  return out
}

// ---- The Live Studio's scene strip (the Evani Live redesign, 2026-12-07) ----
//
// The strip shows five: Intro (the intro video), Screen + camera, Screen only, Camera only and Break
// (the Be right back card). The three in the middle are ordinary scenes, made once from the layout on
// show (so the camera, banner and places carry over) and edited in Project Setup › Edit scenes like any
// other; the owner's own scenes stay and show after them.

export const STANDARD_SCENES = [
  { id: 'screen-camera', name: 'Screen + camera' },
  { id: 'screen-only', name: 'Screen only' },
  { id: 'camera-only', name: 'Camera only' }
] as const
export type StandardSceneId = (typeof STANDARD_SCENES)[number]['id']
export const isStandardScene = (id: unknown): id is StandardSceneId => STANDARD_SCENES.some((s) => s.id === id)

// The camera fills the whole picture, in front of the shared screen (the banner stays on top).
export const FULL_BOX: LayoutBox = { x: 0, y: 0, w: 1, h: 1 }

export function standardLayout(id: StandardSceneId, base: LiveLayout, cameraId: string | null): LiveLayout {
  const cam = cameraId ?? base.camera.sourceId
  if (id === 'screen-only') return cleanLayout({ camera: { on: false } }, base)
  if (id === 'camera-only') {
    const order = cleanOrder(['screen', 'camera', 'banner'])
    return cleanLayout({ order, camera: { on: !!cam, sourceId: cam, box: FULL_BOX } }, base)
  }
  const off = cleanLayout({ camera: { on: false } }, base)
  const boxed = sameBox(base.camera.box, FULL_BOX) ? { ...CAMERA_CORNER_BOX } : base.camera.box
  return cameraTurnedOn(off, cleanLayout({ camera: { on: !!cam, sourceId: cam, box: boxed } }, off))
}

// The scenes with the three standard ones added where missing (never over SCENES_MAX; the owner's own
// scenes and their keys are left as they are).
export function withStandardScenes(scenes: readonly LiveScene[], current: LiveLayout, cameraId: string | null, taken: Iterable<string> = []): LiveScene[] {
  const out = [...scenes]
  const others = [...taken]
  for (const s of STANDARD_SCENES) {
    if (out.some((x) => x.id === s.id)) continue
    if (out.length >= SCENES_MAX) break
    out.push({ id: s.id, name: s.name, layout: standardLayout(s.id, current, cameraId), share: null, hotkey: freeSceneKey(out, others) })
  }
  return out
}

export function newSceneId(scenes: readonly LiveScene[]): string {
  for (let i = scenes.length + 1; ; i++) {
    const id = `scene-${i}`
    if (!scenes.some((s) => s.id === id)) return id
  }
}

// ---- Quick arrangements (the tab's preset buttons) ----

export type LayoutPreset = 'full' | 'cameraCorner' | 'cameraLeft' | 'cameraRight'
export const LAYOUT_PRESETS: readonly LayoutPreset[] = ['full', 'cameraCorner', 'cameraLeft', 'cameraRight']
export const PRESET_LABEL: Record<LayoutPreset, string> = { full: 'Screen fills', cameraCorner: 'Camera corner', cameraLeft: 'Camera left', cameraRight: 'Camera right' }

export function applyPreset(l: LiveLayout, preset: LayoutPreset): LiveLayout {
  const bannerH = l.banner.on && l.banner.dock === 'bottom' && l.banner.makeRoom ? l.banner.size : 0
  const bannerTop = l.banner.on && l.banner.dock === 'top' && l.banner.makeRoom ? l.banner.size : 0
  const free = 1 - bannerH - bannerTop
  if (preset === 'full') return cleanLayout({ screen: { box: null }, camera: { on: false } }, l)
  // the screen fills, the camera a picture-in-picture over it, top right (in front of the screen)
  if (preset === 'cameraCorner') return cameraTurnedOn({ ...l, camera: { ...l.camera, on: false } }, cleanLayout({ screen: { box: null }, camera: { on: true, box: CAMERA_CORNER_BOX } }, l))
  const camW = 0.24
  const camBox = { x: preset === 'cameraLeft' ? 0.015 : 1 - camW - 0.015, y: bannerTop + free * 0.08, w: camW, h: Math.min(free * 0.84, 0.5) }
  const screenBox = { x: preset === 'cameraLeft' ? camW + 0.03 : 0.015, y: bannerTop + 0.01, w: 1 - camW - 0.045, h: free - 0.02 }
  return cleanLayout({ screen: { box: screenBox }, camera: { on: true, box: camBox } }, l)
}

// Which Arrange choice the layout is (the one shown as picked), or null when the user placed the
// boxes themselves. The screen filling the picture is "Screen fills" with the camera off, "Camera
// corner" with it on (wherever its box is).
export function presetOf(l: LiveLayout): LayoutPreset | null {
  const full = !l.screen.box || (l.screen.box.x <= 0.0001 && l.screen.box.y <= 0.0001 && l.screen.box.w >= 0.9999 && l.screen.box.h >= 0.9999)
  if (full) return l.camera.on ? 'cameraCorner' : 'full'
  if (!l.camera.on) return null
  for (const p of ['cameraLeft', 'cameraRight'] as const) {
    const want = applyPreset(l, p)
    if (want.screen.box && l.screen.box && sameBox(want.screen.box, l.screen.box) && sameBox(want.camera.box, l.camera.box)) return p
  }
  return null
}

// ---- Pixels: where each part goes on a W x H picture ----

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)
const evenRect = (r: Rect): Rect => {
  const w = even(r.w)
  const h = even(r.h)
  return { x: Math.round(r.x), y: Math.round(r.y), w, h }
}

const toPx = (b: LayoutBox, W: number, H: number): Rect => ({ x: b.x * W, y: b.y * H, w: b.w * W, h: b.h * H })

// A picture of the given shape, as big as fits inside the rect, centred.
export function containRect(aspect: number, r: Rect): Rect {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  let w = r.w
  let h = w / a
  if (h > r.h) {
    h = r.h
    w = h * a
  }
  return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h }
}

// The banner's strip on the picture.
export function bannerRect(l: LiveLayout, W: number, H: number): Rect {
  const b = l.banner
  if (b.dock === 'free') return toPx(b.box, W, H)
  if (b.dock === 'top' || b.dock === 'bottom') {
    const h = b.size * H
    return { x: 0, y: b.dock === 'top' ? 0 : H - h, w: W, h }
  }
  const w = b.size * W
  return { x: b.dock === 'left' ? 0 : W - w, y: 0, w, h: H }
}

// The space the screen may use: its own box, or what a docked banner leaves.
export function screenArea(l: LiveLayout, W: number, H: number): Rect {
  if (l.screen.box) return toPx(l.screen.box, W, H)
  if (!l.banner.on || !l.banner.makeRoom || l.banner.dock === 'free') return { x: 0, y: 0, w: W, h: H }
  const b = bannerRect(l, W, H)
  if (l.banner.dock === 'bottom') return { x: 0, y: 0, w: W, h: H - b.h }
  if (l.banner.dock === 'top') return { x: 0, y: b.h, w: W, h: H - b.h }
  if (l.banner.dock === 'left') return { x: b.w, y: 0, w: W - b.w, h: H }
  return { x: 0, y: 0, w: W - b.w, h: H }
}

export interface LayoutPixels {
  classic: boolean
  width: number
  height: number
  screenArea: Rect // the box the screen sits in
  screen: Rect // the screen's own picture (its shape kept), flat
  tilt: TiltPlan | null
  camera: Rect | null
  banner: Rect | null
}

// Everything at once, in whole pixels with even sizes (the encoders need them).
export function layoutPixels(o: { layout: LiveLayout; width: number; height: number; screenAspect: number; cameraAspect?: number; cameraOk?: boolean }): LayoutPixels {
  const { layout: l, width: W, height: H } = o
  const classic = isClassicLayout(l)
  const area = screenArea(l, W, H)
  const screen = evenRect(containRect(o.screenAspect, area))
  const tilt = l.screen.tilt.on && Math.abs(l.screen.tilt.deg) >= 0.5 ? tiltPlan({ content: { w: screen.w, h: screen.h }, box: area, deg: l.screen.tilt.deg, canvas: { w: W, h: H } }) : null
  const camera = l.camera.on && o.cameraOk !== false ? evenRect(containRect(o.cameraAspect ?? 16 / 9, toPx(l.camera.box, W, H))) : null
  const banner = l.banner.on ? evenRect(bannerRect(l, W, H)) : null
  if (banner) {
    // a docked strip sits flush on its edge (the even size may have taken a pixel off), and nothing
    // goes past the picture's edge
    if (l.banner.dock === 'bottom') banner.y = H - banner.h
    if (l.banner.dock === 'right') banner.x = W - banner.w
    banner.w = Math.min(banner.w, even(W - banner.x))
    banner.h = Math.min(banner.h, even(H - banner.y))
  }
  return { classic, width: W, height: H, screenArea: evenRect(area), screen, tilt, camera, banner }
}

// The visible screen's edges on the picture: the flat picture, or the corners of the tilted one.
// The screen's selection box is exactly this, with no padding around it.
export function screenBounds(px: Pick<LayoutPixels, 'screen' | 'tilt'>): Rect {
  const q = px.tilt?.quad
  if (!q) return { ...px.screen }
  const xs = q.map((p) => p[0])
  const ys = q.map((p) => p[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

// ---- The tilt: a slight 3D turn of the screen, drawn by ffmpeg's v360 filter ----
//
// The free (LGPL) ffmpeg has no perspective filter, so the turn is a real camera projection:
// v360 sees the screen as a flat picture straight ahead and turns the view by `yaw`. The picture is
// padded on one side first (transparent), so after the turn the screen's middle is straight ahead
// again: the same look as CSS's rotateY with perspective. A 2 px transparent edge keeps the turned
// edges smooth. Every number here is also what the preview uses (the four corners, `quad`).
//
// v360's maths, for its "flat" in and out projections: an output pixel's ray (lx, ly, 1), turned by
// R = Ry(yaw), lands on the input at (x/z, y/z) / tan(fov/2). Going the other way (where an input
// corner lands) uses the transpose of R.

export interface TiltPlan {
  deg: number
  content: { w: number; h: number } // the screen's picture before the turn (captured at this size)
  edge: number // transparent pixels around it
  padLeft: number // transparent pixels added on the near side so the middle stays ahead
  padRight: number
  inW: number // the padded picture v360 reads
  inH: number
  ihFov: number
  ivFov: number
  hFov: number
  vFov: number
  outW: number // v360's picture
  outH: number
  x: number // where it goes on the stream's picture
  y: number
  quad: [number, number][] // the screen's corners on the stream's picture: top-left, top-right, bottom-right, bottom-left
}

export const TILT_EDGE = 2
const TILT_HALF_FOV = 25 // degrees: the screen spans 50° of the view; a gentle perspective

const rad = (d: number) => (d * Math.PI) / 180
const deg = (r: number) => (r * 180) / Math.PI

export function tiltPlan(o: { content: { w: number; h: number }; box: Rect; deg: number; canvas?: { w: number; h: number } }): TiltPlan {
  const th = rad(Math.max(TILT_MIN, Math.min(TILT_MAX, o.deg)))
  const cw = even(o.content.w)
  const ch = even(o.content.h)
  const T = Math.tan(rad(TILT_HALF_FOV))
  const perPx = (2 * T) / cw // tangent units per input pixel (square pixels)
  const pad = even(Math.round((Math.abs(Math.tan(th)) * cw) / T))
  const e = TILT_EDGE
  const padLeft = th > 0 ? pad : 0
  const padRight = th < 0 ? pad : 0
  const inW = cw + 2 * e + pad
  const inH = ch + 2 * e
  const uc = ((padLeft - padRight) / 2) * perPx // the screen's middle, in input tangent units
  const s = Math.sin(th)
  const c = Math.cos(th)
  // where an input point (tangent units) lands in the output view (tangent units)
  const land = (U: number, V: number): [number, number] => {
    const z = s * U + c
    return [(c * U - s) / z, V / z]
  }
  const halfW = (cw / 2) * perPx
  const halfH = (ch / 2) * perPx
  const ew = (cw / 2 + e) * perPx
  const eh = (ch / 2 + e) * perPx
  const outer = [land(uc - ew, -eh), land(uc + ew, -eh), land(uc + ew, eh), land(uc - ew, eh)]
  const Hx = Math.max(...outer.map((p) => Math.abs(p[0])))
  const Hy = Math.max(...outer.map((p) => Math.abs(p[1])))
  const k = Math.min(o.box.w / (2 * Hx), o.box.h / (2 * Hy)) // output pixels per tangent unit
  let outW = even(Math.ceil(2 * Hx * k))
  let outH = even(Math.ceil(2 * Hy * k))
  if (o.canvas) {
    outW = Math.min(outW, even(o.canvas.w))
    outH = Math.min(outH, even(o.canvas.h))
  }
  const hFov = 2 * deg(Math.atan(outW / (2 * k)))
  const vFov = 2 * deg(Math.atan(outH / (2 * k)))
  let x = Math.round(o.box.x + (o.box.w - outW) / 2)
  let y = Math.round(o.box.y + (o.box.h - outH) / 2)
  if (o.canvas) {
    x = Math.max(0, Math.min(x, o.canvas.w - outW))
    y = Math.max(0, Math.min(y, o.canvas.h - outH))
  }
  const corners = [land(uc - halfW, -halfH), land(uc + halfW, -halfH), land(uc + halfW, halfH), land(uc - halfW, halfH)]
  const quad = corners.map(([lx, ly]) => [x + outW / 2 + lx * k, y + outH / 2 + ly * k] as [number, number])
  return {
    deg: deg(th),
    content: { w: cw, h: ch },
    edge: e,
    padLeft,
    padRight,
    inW,
    inH,
    ihFov: 2 * deg(Math.atan((inW / 2) * perPx)),
    ivFov: 2 * deg(Math.atan((inH / 2) * perPx)),
    hFov,
    vFov,
    outW,
    outH,
    x,
    y,
    quad
  }
}

// The CSS transform that puts a w x h element's corners on four points (a homography as
// matrix3d), so the preview's tilted screen sits exactly on the stream's quad.
export function quadMatrix3d(w: number, h: number, quad: readonly (readonly [number, number])[]): string {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad
  // the unit square → quad (Heckbert's projective mapping)
  const dx1 = x1 - x2
  const dx2 = x3 - x2
  const dy1 = y1 - y2
  const dy2 = y3 - y2
  const sx = x0 - x1 + x2 - x3
  const sy = y0 - y1 + y2 - y3
  const den = dx1 * dy2 - dx2 * dy1
  const g = den ? (sx * dy2 - dx2 * sy) / den : 0
  const hh = den ? (dx1 * sy - sx * dy1) / den : 0
  const a = x1 - x0 + g * x1
  const b = x3 - x0 + hh * x3
  const d = y1 - y0 + g * y1
  const e = y3 - y0 + hh * y3
  // then the element's w x h → the unit square
  const m = [a / w, d / w, 0, g / w, b / h, e / h, 0, hh / h, 0, 0, 1, 0, x0, y0, 0, 1]
  return `matrix3d(${m.map((v) => (Math.abs(v) < 1e-12 ? 0 : +v.toFixed(10))).join(',')})`
}

// ---- Plain words for the tab and the Go live question ----

export function layoutWords(l: LiveLayout, templateName: string | null): string {
  if (isClassicLayout(l)) return 'The shared picture fills the stream'
  const parts = [l.screen.tilt.on ? `screen tilted ${Math.abs(l.screen.tilt.deg)}°` : 'screen']
  if (l.camera.on) parts.push('camera')
  if (l.banner.on) parts.push(`banner${templateName ? ` “${templateName}”` : ''} (${DOCK_LABEL[l.banner.dock].toLowerCase()})`)
  return parts.join(' + ')
}

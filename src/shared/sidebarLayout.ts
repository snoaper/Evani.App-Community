// The left sidebar's sections and how you resize them (Sidebar.tsx, sidebarPanes.ts).
//
// Top to bottom: Projects (takes whatever room is left), Devices, Chats, and the
// bottom area (away switch, usage, buttons). A drag handle sits on each of the three
// lines between them. Dragging a line moves it: the section above it grows and the one
// below shrinks (or the other way), between each section's minimum and maximum. The line
// above the bottom area is the exception: it trades with Projects (the remainder), so
// Chats keeps its size and the bottom area can be raised well past its content, giving the
// notifications under "I'm away" room to stack (the empty room is theirs). Devices,
// Chats and the bottom area keep a height in pixels once you have dragged them (null =
// its natural size, as before); Projects is always the remainder. Pure: no DOM, no
// Electron, so tests can check it.
// Chats replaced the Lobby (src/shared/quickChats.ts) but keeps its internal id 'lobby' here:
// sizes people already saved are stored under it.

export type PaneId = 'devices' | 'lobby' | 'footer'
export type Boundary = 'projects-devices' | 'devices-lobby' | 'lobby-footer'

/** Pixels per section; null = not resized yet (its natural size, capped). */
export type SidebarLayout = Record<PaneId, number | null>

export const EMPTY_LAYOUT: SidebarLayout = { devices: null, lobby: null, footer: null }

// The least each section keeps, so none can disappear. Devices only counts while it is open.
export const PROJECTS_MIN = 130
export const PANE_MIN: Record<PaneId, number> = { devices: 70, lobby: 76, footer: 164 }
export const PANE_MAX = 2000
/** Arrow keys move a line this far (Shift: the larger step). */
export const KEY_STEP = 16
export const KEY_STEP_BIG = 64
/** The room the bottom area always leaves above it (Projects, the Devices heading, Chats): its
 *  most, when dragged or saved, is the sidebar's height less this. The same figure caps it in CSS
 *  (footerStyle), so a saved height gives way again in a smaller window. */
export const FOOTER_ROOM_ABOVE = 290

/** The tallest the bottom area may be dragged to in a sidebar this tall. */
export function footerLimit(sidebarHeight: number): number {
  return Math.max(PANE_MIN.footer, Math.round(sidebarHeight - FOOTER_ROOM_ABOVE))
}

/** The Evani.Link box at the top (LinkQuickSwitch.tsx) shows in full (the box, then Use Remote Computer's Resources and
 *  View Screen Share under it, about 200 px) only in a sidebar at least this tall. The other sections' minimums add up to
 *  about 500 px (EVANI AI 54, Projects 130, Devices 70, Chats 76, the bottom area 164), so a shorter sidebar (the smallest
 *  window's is 608 px, a 13-inch laptop at 150% is 640 px) would push Settings and the rest of the bottom area off the
 *  bottom. Below it the box is short: the same box in less height, with the rest of the card behind one "More" button
 *  that opens the card's drop-down. Decided from the sidebar's own measured height, not the window's. */
export const LINK_SHORT_BELOW = 760

/** Whether the Evani.Link box shows short in a sidebar this tall (0 = not measured yet: the full box). */
export function linkLaneShort(sidebarHeight: number): boolean {
  return sidebarHeight > 0 && sidebarHeight < LINK_SHORT_BELOW
}

const ORDER = ['projects', 'devices', 'lobby', 'footer'] as const
type Section = (typeof ORDER)[number]
export type Heights = Record<Section, number>

/** Which sections a line sits between: [above, below]. */
export function neighbours(boundary: Boundary, devicesOpen: boolean): [Section, Section] {
  // The bottom area's line moves the bottom area alone; Projects (the remainder) gives or takes the room.
  if (boundary === 'lobby-footer') return ['projects', 'footer']
  const index = boundary === 'projects-devices' ? 0 : 1
  const usable = (s: Section) => s !== 'devices' || devicesOpen // a closed Devices is only its header: it cannot be resized
  let above = index
  while (above > 0 && !usable(ORDER[above])) above--
  let below = index + 1
  while (below < ORDER.length - 1 && !usable(ORDER[below])) below++
  return [ORDER[above], ORDER[below]]
}

export interface DragInput {
  boundary: Boundary
  /** How far the line moves: positive = down. */
  delta: number
  /** The sections' heights as they are now (measured). */
  heights: Heights
  devicesOpen: boolean
  /** The tallest the bottom area may be (footerLimit: the sidebar's height less FOOTER_ROOM_ABOVE).
   *  Not its content: the room past the content is where more notifications go. */
  footerMax: number
}

/** The new pixel heights for the sections a drag changes (the others are left out). */
export function dragBoundary(input: DragInput): Partial<SidebarLayout> {
  const [above, below] = neighbours(input.boundary, input.devicesOpen)
  const { heights } = input
  const min = (s: Section) => (s === 'projects' ? PROJECTS_MIN : PANE_MIN[s])
  const max = (s: Section) => (s === 'projects' ? PANE_MAX : s === 'footer' ? Math.max(min('footer'), input.footerMax) : PANE_MAX)
  const a = heights[above]
  const b = heights[below]
  // Above gets d taller, below d shorter; keep both inside their limits.
  const lo = Math.max(min(above) - a, b - max(below))
  const hi = Math.min(max(above) - a, b - min(below))
  const d = lo > hi ? 0 : Math.min(hi, Math.max(lo, Math.round(input.delta)))
  const out: Partial<SidebarLayout> = {}
  if (above !== 'projects') out[above] = Math.round(a + d)
  if (below !== 'projects') out[below] = Math.round(b - d)
  return out
}

/** Double-click on a line: the sections it sits between go back to their natural size. */
export function resetBoundary(boundary: Boundary, devicesOpen: boolean): Partial<SidebarLayout> {
  const [above, below] = neighbours(boundary, devicesOpen)
  const out: Partial<SidebarLayout> = {}
  if (above !== 'projects') out[above] = null
  if (below !== 'projects') out[below] = null
  return out
}

/** A saved size: a whole number of pixels within the limits, or null (not set). */
function savedSize(value: unknown, pane: PaneId): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(Math.min(PANE_MAX, Math.max(PANE_MIN[pane], value)))
}

/** Reads what was saved; anything missing or odd means "natural size". */
export function parseLayout(raw: string | null | undefined): SidebarLayout {
  if (!raw) return { ...EMPTY_LAYOUT }
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    return { devices: savedSize(v.devices, 'devices'), lobby: savedSize(v.lobby, 'lobby'), footer: savedSize(v.footer, 'footer') }
  } catch {
    return { ...EMPTY_LAYOUT }
  }
}

export function serializeLayout(layout: SidebarLayout): string {
  return JSON.stringify(layout)
}

/** The inline style for a section: its saved height (it can still give way in a short window), or none. */
export function paneStyle(size: number | null): { flex: string; maxHeight: string } | undefined {
  return size === null ? undefined : { flex: `0 1 ${size}px`, maxHeight: 'none' }
}

/** The bottom area's inline style: its saved height, never more than the sidebar less FOOTER_ROOM_ABOVE
 *  (so a height saved in a big window is clamped again in a small one), or none (its natural size). */
export function footerStyle(size: number | null): { flex: string; maxHeight: string } | undefined {
  return size === null ? undefined : { flex: `0 1 ${size}px`, maxHeight: `calc(100% - ${FOOTER_ROOM_ABOVE}px)` }
}

// Widths of the left sidebar and the right project panel: the limits and the
// clamping, kept here (no Electron, no DOM) so tests can check them.

export const SIDEBAR_DEFAULT = 230
export const SIDEBAR_RAIL = 56
export const SIDEBAR_MIN = 200 // narrower and the project rows and footer buttons start to clip
export const SIDEBAR_MAX = SIDEBAR_DEFAULT * 3 // 690: three times the usual width
// While the Evani.Link status box shows at the top of the sidebar, the sidebar is at least this wide, so the box's
// detail (both computers' icons, the linked PC's name, speed and response) isn't cut off (the owner, 18 Nov 2026: "I
// also want to set a minimum size for the lane that it's in, so that it can actually show the detail"). A window too
// narrow for it gives the sidebar what room there is, and the box shrinks by itself (sidebarRail.css).
export const LINK_LANE_MIN = 320
export const SPLITTER_WIDTH = 5
export const CHAT_MIN = 420 // the chat column never gets narrower than this
export const PROJECT_MIN_SHOWN = 300 // the project side gives way down to this in a small window
export const PROJECT_MIN_DRAG = 360 // the narrowest you can drag the project side

/** A saved or dragged left sidebar width, kept between the minimum and the
 *  maximum (3x the default). In a small window the room left for the chat and the
 *  project side's minimum lowers the maximum, but never below the minimum.
 *  `laneMin`: a larger minimum for what the sidebar shows now (LINK_LANE_MIN), kept
 *  while the window has the room for it; it never changes the saved width. */
export function clampSidebarWidth(width: number | null | undefined, windowWidth: number, laneMin: number = SIDEBAR_MIN): number {
  const wanted = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : SIDEBAR_DEFAULT
  const room = windowWidth - SPLITTER_WIDTH * 2 - CHAT_MIN - PROJECT_MIN_SHOWN
  const max = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, room))
  const min = Math.max(SIDEBAR_MIN, Math.min(laneMin, max))
  return Math.round(Math.max(min, Math.min(wanted, max)))
}

/** Collapse changes only the displayed width, never the saved expanded width. */
export function shownSidebarWidth(width: number | null | undefined, windowWidth: number, collapsed: boolean, laneMin: number = SIDEBAR_MIN): number {
  return collapsed ? SIDEBAR_RAIL : clampSidebarWidth(width, windowWidth, laneMin)
}

/** The project side's width as shown: yours, unless the window is too narrow. */
export function shownProjectWidth(width: number, sidebarWidth: number, windowWidth: number): number {
  return Math.max(PROJECT_MIN_SHOWN, Math.min(width, windowWidth - sidebarWidth - SPLITTER_WIDTH * 2 - CHAT_MIN))
}

/** The project side's width while dragging its bar. */
export function dragProjectWidth(width: number, sidebarWidth: number, windowWidth: number): number {
  return Math.min(Math.max(width, PROJECT_MIN_DRAG), windowWidth - sidebarWidth - CHAT_MIN)
}

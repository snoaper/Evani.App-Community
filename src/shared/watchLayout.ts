// Where the watch panels sit (src/renderer/src/watchHost.tsx), pure so tests load it.
//
// They live inside the project panel on the right, never over the chat or its
// message box: tiled from the bottom right, side by side when there's room and
// stacked when there isn't, each kept readable. You can move one by its header
// and size it from its corner; where you put it is remembered for the session
// and always kept inside that area. Minimised panels become chips along the
// area's bottom edge.

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// A panel's top-left corner and width; its height follows (header + a 16:10 picture).
export interface Place {
  x: number
  y: number
  width: number
}

export const WATCH_HEAD_PX = 72 // title, place and the "Watching only" line
export const WATCH_MIN_W = 240
export const WATCH_DEFAULT_MAX_W = 560
export const WATCH_GAP = 10
export const WATCH_CHIP_ROW = 40 // a row of minimised chips (with its gap)
const INSET = 12
const TOP_INSET = 52 // clear of the project panel's tabs

export const panelHeight = (width: number): number => Math.round(WATCH_HEAD_PX + (width * 10) / 16)
const widthForHeight = (height: number): number => Math.floor(((height - WATCH_HEAD_PX) * 16) / 10)

// The area panels may use: the project panel (less its tabs and a margin), or, with
// no project panel to use, the right half of the window.
export function dockArea(projectSide: Rect | null, viewport: { width: number; height: number }): Rect {
  const side = projectSide && projectSide.width >= 200 && projectSide.height >= 200 ? projectSide : { x: Math.round(viewport.width / 2), y: 0, width: Math.round(viewport.width / 2), height: viewport.height }
  return { x: side.x + INSET, y: side.y + TOP_INSET, width: Math.max(0, side.width - 2 * INSET), height: Math.max(0, side.height - TOP_INSET - INSET) }
}

// Default places for n panels: the layout (columns × rows) that gives the widest panels.
export function tile(area: Rect, n: number): Place[] {
  if (n <= 0) return []
  let best = { cols: 1, rows: n, width: 0 }
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const byWidth = (area.width - WATCH_GAP * (cols - 1)) / cols
    const byHeight = widthForHeight((area.height - WATCH_GAP * (rows - 1)) / rows)
    const width = Math.floor(Math.min(WATCH_DEFAULT_MAX_W, byWidth, byHeight))
    if (width > best.width) best = { cols, rows, width }
  }
  const width = Math.max(Math.min(WATCH_MIN_W, area.width), best.width)
  const height = panelHeight(width)
  const right = area.x + area.width
  const bottom = area.y + area.height
  return Array.from({ length: n }, (_, i) => {
    const col = i % best.cols
    const row = Math.floor(i / best.cols)
    return { x: Math.round(right - (col + 1) * width - col * WATCH_GAP), y: Math.round(Math.max(area.y, bottom - (row + 1) * height - row * WATCH_GAP)), width }
  })
}

// Keep a place inside the area: narrower if it must be, then moved in.
export function clampPlace(p: Place, area: Rect): Place {
  let width = Math.min(Math.max(p.width, Math.min(WATCH_MIN_W, area.width)), area.width)
  if (panelHeight(width) > area.height) width = Math.max(160, Math.min(width, widthForHeight(area.height)))
  const height = panelHeight(width)
  const x = Math.min(Math.max(p.x, area.x), area.x + area.width - width)
  const y = Math.min(Math.max(p.y, area.y), area.y + Math.max(0, area.height - height))
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width) }
}

// Every open panel's place: where you put it (kept inside), else its tile.
// Minimised ones are chips, so the panels leave room for the chip row.
export function arrange(area: Rect, keys: readonly string[], saved: Readonly<Record<string, Place | undefined>>, minimised: ReadonlySet<string>): { places: Record<string, Place>; chipRow: Rect } {
  const anyMin = keys.some((k) => minimised.has(k))
  const panels: Rect = anyMin ? { ...area, height: Math.max(0, area.height - WATCH_CHIP_ROW) } : area
  const shown = keys.filter((k) => !minimised.has(k))
  // Every panel keeps its tile, so moving one never makes another jump onto it.
  const tiles = tile(panels, shown.length)
  const places: Record<string, Place> = {}
  shown.forEach((k, i) => (places[k] = clampPlace(saved[k] ?? tiles[i], panels)))
  return { places, chipRow: { x: area.x, y: area.y + area.height - (WATCH_CHIP_ROW - WATCH_GAP), width: area.width, height: WATCH_CHIP_ROW - WATCH_GAP } }
}

export const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

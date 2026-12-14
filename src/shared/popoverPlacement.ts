// Where a small popup menu goes so it always stays fully inside the window.
// A chip's menu used to hang from the chip's right edge, 320px wide: a chip near the left of a
// narrow panel pushed it off the left edge (and the panel clipped it). This picks the side with
// room, clamps to the window with a margin, flips above the chip near the bottom edge, and
// returns a maximum height so a tall menu scrolls inside itself. Pure: the renderer measures,
// this decides (renderer/src/popoverPlacement.ts applies it).

export interface PlaceBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PlaceInput {
  anchor: PlaceBox
  /** The menu's natural size (its content height, before any maximum). */
  size: { width: number; height: number }
  viewport: { width: number; height: number }
  /** The sideways span of the panel the chip sits in (optional): used when the menu fits in it. */
  bounds?: { left: number; right: number }
  /** Smallest distance kept from every window edge. */
  margin?: number
  /** Distance between the chip and the menu. */
  gap?: number
  /** A cap on the menu's height (the menu's own CSS maximum). */
  maxHeight?: number
}

export interface Placement {
  left: number
  top: number
  width: number
  /** The height the menu may use; a taller menu scrolls inside itself. */
  maxHeight: number
  side: 'below' | 'above'
  align: 'end' | 'start'
}

export function placePopover(input: PlaceInput): Placement {
  const margin = input.margin ?? 8
  const gap = input.gap ?? 4
  const { anchor, viewport } = input
  // Sideways room: the panel the chip sits in when the menu fits inside it, else the whole window.
  const win = { left: 0, right: viewport.width }
  const own = input.bounds && input.bounds.right - input.bounds.left >= input.size.width + margin * 2 ? input.bounds : undefined
  const span = own ? { left: Math.max(win.left, own.left), right: Math.min(win.right, own.right) } : win
  const roomLeft = span.left + margin
  const roomRight = span.right - margin
  const width = Math.max(0, Math.min(input.size.width, roomRight - roomLeft))

  // Sideways: hang from the chip's right edge (growing left) when that fits, else from its left
  // edge (growing right), else whichever overflows less; then clamp into the room.
  const endLeft = anchor.right - width
  const startLeft = anchor.left
  const overflow = (left: number) => Math.max(0, roomLeft - left) + Math.max(0, left + width - roomRight)
  const align: 'end' | 'start' = overflow(endLeft) <= overflow(startLeft) ? 'end' : 'start'
  const wanted = align === 'end' ? endLeft : startLeft
  const left = Math.max(roomLeft, Math.min(wanted, roomRight - width))

  // Up or down: below the chip when it fits, else above when it fits, else the roomier side
  // (the menu then scrolls inside itself).
  const below = Math.max(0, viewport.height - anchor.bottom - gap - margin)
  const above = Math.max(0, anchor.top - gap - margin)
  const cap = input.maxHeight && input.maxHeight > 0 ? input.maxHeight : Infinity
  const height = Math.min(input.size.height, cap)
  const side: 'below' | 'above' = height <= below ? 'below' : height <= above ? 'above' : below >= above ? 'below' : 'above'
  const room = Math.min(cap, side === 'below' ? below : above)
  const used = Math.min(height, room)
  const top = side === 'below' ? anchor.bottom + gap : anchor.top - gap - used
  return { left, top, width, maxHeight: room, side, align }
}

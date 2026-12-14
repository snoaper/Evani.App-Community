// Is an event's target inside a box? For the "close this menu when the click lands outside it"
// handlers. A window `blur` (or `focus`) event's target is the window itself, which is not a DOM
// Node, so `box.contains(event.target)` throws "parameter 1 is not of type 'Node'". Anything that is
// not a Node, or a missing box, counts as outside. Electron-free and DOM-free: only duck-types.

// Method syntax on purpose: it lets a real HTMLElement (contains(Node | null)) be passed in.
type NodeLike = { contains(other: never): boolean }

export function isInsideBox(box: NodeLike | null | undefined, target: unknown): boolean {
  if (!box || target === null || target === undefined) return false
  // A real DOM Node has a numeric nodeType; window, document fragments of other kinds and plain objects don't.
  if (typeof (target as { nodeType?: unknown }).nodeType !== 'number') return false
  try {
    return box.contains(target as never)
  } catch {
    return false
  }
}

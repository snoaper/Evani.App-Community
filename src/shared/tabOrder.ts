// The order of a project's top tabs, saved per project (Project.tabOrder; ProjectPanel.tsx drags
// and Ctrl+Shift+Left/Right move tabs, src/main/tabAccess.ts saves). Pure: no Electron or React.
// tests/tabOrder.test.mjs.
//
// The saved list is a plain list of tab ids. It is only a preference over the default order:
//   - a tab not in the list (added later, custom tabs included) goes at the end, in default order;
//   - an id in the list that is not on the bar (removed, hidden, not installed) is skipped, but keeps
//     its place in the saved list, so turning the tab back on puts it back where it was;
//   - no list (never saved, or reset) means the default order.

const MAX_TABS = 200

// A saved order, cleaned: strings only, no repeats, no oversize. Anything else is "no order".
export function cleanTabOrder(order: unknown): string[] {
  if (!Array.isArray(order)) return []
  const out: string[] = []
  for (const id of order) if (typeof id === 'string' && id && id.length <= 200 && !out.includes(id) && out.length < MAX_TABS) out.push(id)
  return out
}

// The tabs in the saved order. `tabs` come in default order (the bar's usual order).
export function orderTabs<T extends { id: string }>(tabs: readonly T[], order: readonly string[] | undefined): T[] {
  const saved = cleanTabOrder(order)
  if (!saved.length) return [...tabs]
  const byId = new Map(tabs.map((t) => [t.id, t] as const))
  const out: T[] = []
  for (const id of saved) {
    const t = byId.get(id)
    if (t) {
      out.push(t)
      byId.delete(id)
    }
  }
  for (const t of tabs) if (byId.has(t.id)) out.push(t) // new tabs: the end, in default order
  return out
}

// The order to save after moving one tab so it sits at `toIndex` among the tabs now on the bar
// (`visible`, in their current order; toIndex counts after the tab is taken out, 0..visible.length-1).
// Hidden or removed tabs named in `order` keep their slots. Returns the full list to save
// (every tab in `all`, in its new place), or null when nothing changes.
export function moveTabTo(all: readonly string[], order: readonly string[] | undefined, visible: readonly string[], id: string, toIndex: number): string[] | null {
  const from = visible.indexOf(id)
  if (from < 0) return null
  const to = Math.max(0, Math.min(visible.length - 1, Math.trunc(toIndex)))
  if (to === from) return null
  const nextVisible = visible.filter((v) => v !== id)
  nextVisible.splice(to, 0, id)
  // The full list now (saved order merged with every known tab), the visible slots refilled in the new order.
  const full = orderTabs(all.map((a) => ({ id: a })), order).map((t) => t.id)
  const shown = new Set(visible)
  let i = 0
  const next = full.map((t) => (shown.has(t) ? nextVisible[i++] : t))
  // Ids named in the saved order that are no longer in `all` (removed tabs) are not carried forward.
  return next
}

// One step left (-1) or right (+1): the order to save, or null at the edge.
export function stepTab(all: readonly string[], order: readonly string[] | undefined, visible: readonly string[], id: string, dir: -1 | 1): string[] | null {
  const from = visible.indexOf(id)
  if (from < 0) return null
  const to = from + dir
  if (to < 0 || to >= visible.length) return null
  return moveTabTo(all, order, visible, id, to)
}

// Where a dragged tab lands: `rects` are the other tabs' [left, right] (the dragged one left out), in
// order; the tab goes before the first one whose middle is right of the pointer. Returns the index among
// the others (0..rects.length) — the same number moveTabTo's toIndex wants.
export function dropIndex(rects: readonly { left: number; right: number }[], pointerX: number): number {
  let i = 0
  while (i < rects.length && pointerX > (rects[i].left + rects[i].right) / 2) i++
  return i
}

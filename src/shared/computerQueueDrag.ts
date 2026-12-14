// Drag and drop in the computer queue's Waiting list (ComputerQueuePanel.tsx): where a dragged row would land.
// Everything is by job id, never by row index, so a line that changes while the owner drags (a job admitted, stopped or
// added; the waiting-minute counters ticking) never moves the wrong job. The drop calls queue.moveTo(id, beforeId)
// (src/main/computerQueueCore.ts), the same order the ▲▼ arrows change.

/**
 * The id the dragged job would go in front of when dropped near `overId` (null: at the end), or undefined when the drop
 * would change nothing (onto itself, or where it already is) or either job is no longer waiting.
 * `lowerHalf`: the pointer is in the lower half of the row it is over, so the job goes after that row.
 */
export function dropBefore(waitingIds: readonly string[], dragId: string, overId: string, lowerHalf: boolean): string | null | undefined {
  const from = waitingIds.indexOf(dragId)
  const over = waitingIds.indexOf(overId)
  if (from < 0 || over < 0) return undefined
  const before = lowerHalf ? (waitingIds[over + 1] ?? null) : overId
  if (before === dragId) return undefined
  const next = waitingIds[from + 1] ?? null
  if (before === next) return undefined
  return before
}

/** The line as it will be once `dragId` is dropped before `before` (null: last); the same line when nothing would move. */
export function orderAfterDrop(waitingIds: readonly string[], dragId: string, before: string | null): string[] {
  const rest = waitingIds.filter((id) => id !== dragId)
  if (!waitingIds.includes(dragId)) return [...waitingIds]
  const at = before === null ? rest.length : rest.indexOf(before)
  if (at < 0) return [...waitingIds]
  rest.splice(at, 0, dragId)
  return rest
}

// Progress and cancel for a removal run, without touching any check. The four removers (diskScanCore.ts deleteItems,
// diskPlacesCore.ts deleteVersions, diskExternalCore.ts deleteExternal, diskCopiesCore.ts removeCopies) each keep their
// own delete-time checks exactly as they were; they only (1) say which item they are on, (2) are listened to as each
// item ends (deleted, or left with its why), and (3) ask "stop?" between items. Nothing here decides what may go:
// a hook that throws is ignored and `stop` can only make a run END EARLY, never skip a check or remove more.

import type { DeleteResult } from '../shared/diskRetention'

export interface RemovedItem {
  id: string
  deleted: boolean
  bytes: number // what it freed (when it was left: what went of it all the same, else 0)
  why?: string // why it was left
}

export interface RemoveHooks {
  /** The item the remover is on now (called before its checks). */
  start?: (id: string) => void
  /** An item ended: removed, or left as it was. Called once per item. */
  item?: (e: RemovedItem) => void
  /** True: do not begin another item (the one running finishes). */
  stop?: () => boolean
  /** One more file or folder removed inside the item being deleted (so a big folder shows it is moving). */
  file?: () => void
}

/** Make `result` report each item that lands in it. Used by each remover on the result it builds. */
export function watched(result: DeleteResult, hooks?: RemoveHooks): DeleteResult {
  if (!hooks?.item) return result
  const say = (e: RemovedItem) => {
    try {
      hooks.item!(e)
    } catch {
      // a listener's trouble never reaches the removal
    }
  }
  const del = result.deleted
  const skip = result.skipped
  del.push = (...xs) => {
    for (const x of xs) say({ id: x.id, deleted: true, bytes: x.bytes })
    return Array.prototype.push.apply(del, xs)
  }
  skip.push = (...xs) => {
    for (const x of xs) say({ id: x.id, deleted: false, bytes: x.freed ?? 0, why: x.why })
    return Array.prototype.push.apply(skip, xs)
  }
  return result
}

export function started(hooks: RemoveHooks | undefined, id: string): void {
  try {
    hooks?.start?.(id)
  } catch {
    // ignored
  }
}

/** The `onFile` to hand the remover: tells `hooks.file` each file it removes; a listener's trouble is ignored. */
export function fileStep(hooks: RemoveHooks | undefined): (() => void) | undefined {
  if (!hooks?.file) return undefined
  return () => {
    try {
      hooks.file!()
    } catch {
      // ignored
    }
  }
}

export function stopped(hooks: RemoveHooks | undefined): boolean {
  try {
    return hooks?.stop?.() === true
  } catch {
    return false
  }
}

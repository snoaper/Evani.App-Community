// Project groups in the sidebar's project list (src/shared/projectGroups.ts).
//
//   projectGroups:apply   one change (new group, rename, delete, move a project, open/close,
//                         reorder); answers with the new state. Saved in settings.json only.

import { updateState } from './store'
import { userProjects } from '../shared/assistant'
import { applyGroupOp, type GroupOp } from '../shared/projectGroups'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// onChanged: tells connected phones to look at the list again (Evani Remote shows the same groups and order).
export function registerProjectGroups(handle: Handle, onChanged?: () => void): void {
  handle('projectGroups:apply', (op: GroupOp) => {
    if (!op || typeof op !== 'object' || typeof (op as GroupOp).op !== 'string') throw new Error('Unknown group change.')
    const next = updateState((s) => {
      const applied = applyGroupOp({ groups: s.projectGroups ?? [], order: s.projectOrder ?? [] }, op, userProjects(s.projects).map((p) => p.id))
      s.projectGroups = applied.groups
      if (applied.order.length || s.projectOrder) s.projectOrder = applied.order
    })
    try {
      onChanged?.()
    } catch {
      /* a phone not told is told by the next change */
    }
    return next
  })
}

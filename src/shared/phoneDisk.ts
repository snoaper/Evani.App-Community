// EVANI AI's all-projects Disk clean-up card on the paired phone (docs/remote.md, "Every card on the phone"; the owner,
// 2026-11-17: "all card ls should ba answerable on the phone no card should push to open on pc").
//
// The phone shows the PC's own view (DiskAllProjectsPanel.tsx): the same list, tick boxes, groups, Keep, Check again and
// the same one confirm. Every call names the card it is made from (its chat item id) and the PC refuses it unless that
// card is still in EVANI AI's chat and is the newest one there (the one the PC shows open):
//   disk.read  (any paired phone)        the overview, one project's list, the tools' look
//   disk.act   (phones allowed to send)  Keep / Undo, Check again (and "Check all and remove what can go" when that is
//                                        on), Cancel, a look after a delete, a tool's preview, and the confirmed delete
//                                        or tool clean-up
// A delete runs the PC's own disk:delete for that project (the same preview, the same checks of every item, the same
// allowed folders, the same job checks), only with the confirm, and counts once: each confirm carries its own id and the
// PC carries out each (confirm, project) once. Nothing here deletes anything; src/main/diskClean.ts does.
// Pure: no Electron, no DOM.

export type DiskRead = { kind: 'all' } | { kind: 'list'; projectId: string } | { kind: 'tools' }

export type DiskOp =
  | { kind: 'delete'; confirmId: string; projectId: string; scanId: string; ids: string[] } // the list's confirm, one project
  | { kind: 'keep'; projectId: string; itemId: string; on: boolean } // Keep / Undo on a row (deletes nothing)
  | { kind: 'look'; projectId: string } // a look at one project after its delete (deletes nothing)
  | { kind: 'check'; removing: boolean } // Check again; removing: "Check all and remove what can go" (that setting on)
  | { kind: 'cancel' } // Cancel a check
  | { kind: 'tools-look' } // ask the tools again (deletes nothing)
  | { kind: 'tools-preview'; taskId: string } // what a tool's own clean-up would remove (deletes nothing)
  | { kind: 'tools-run'; confirmId: string; previewId: string } // a tool's clean-up, confirmed

export const MAX_DISK_IDS = 5000
export const DISK_WORDS = {
  gone: 'Not allowed: that disk clean-up card is no longer open. Look at the newest one.',
  twice: 'Not allowed: that confirm was already carried out. Nothing more was removed.',
  notHere: 'Not allowed: that project isn’t on this phone.'
} as const

const ID = /^[A-Za-z0-9._:@-]{1,200}$/
const ITEM = /^[^\0\r\n]{1,600}$/
const CONFIRM = /^[A-Za-z0-9_-]{16,64}$/
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

export const isConfirmId = (v: unknown): v is string => typeof v === 'string' && CONFIRM.test(v)

export function cleanDiskRead(v: unknown): DiskRead | null {
  const o = obj(v)
  if (!o) return null
  if (o.kind === 'all' || o.kind === 'tools') return { kind: o.kind }
  if (o.kind === 'list' && isId(o.projectId)) return { kind: 'list', projectId: o.projectId }
  return null
}

export function cleanDiskOp(v: unknown): DiskOp | null {
  const o = obj(v)
  if (!o) return null
  switch (o.kind) {
    case 'delete': {
      if (!isConfirmId(o.confirmId) || !isId(o.projectId) || !isId(o.scanId) || !Array.isArray(o.ids)) return null
      if (!o.ids.length || o.ids.length > MAX_DISK_IDS || !o.ids.every((i) => typeof i === 'string' && ITEM.test(i))) return null
      return { kind: 'delete', confirmId: o.confirmId, projectId: o.projectId, scanId: o.scanId, ids: [...new Set(o.ids as string[])] }
    }
    case 'keep':
      return isId(o.projectId) && typeof o.itemId === 'string' && ITEM.test(o.itemId) && typeof o.on === 'boolean' ? { kind: 'keep', projectId: o.projectId, itemId: o.itemId, on: o.on } : null
    case 'look':
      return isId(o.projectId) ? { kind: 'look', projectId: o.projectId } : null
    case 'check':
      return typeof o.removing === 'boolean' ? { kind: 'check', removing: o.removing } : null
    case 'cancel':
    case 'tools-look':
      return { kind: o.kind }
    case 'tools-preview':
      return isId(o.taskId) ? { kind: 'tools-preview', taskId: o.taskId } : null
    case 'tools-run':
      return isConfirmId(o.confirmId) && isId(o.previewId) ? { kind: 'tools-run', confirmId: o.confirmId, previewId: o.previewId } : null
    default:
      return null
  }
}

// The PC's side, given its own handlers (src/main/diskClean.ts phoneDiskPort) and what is open now: the card check first,
// then the project check, then counts-once, then exactly the PC's own handler. `refuse` throws.
export interface DiskCardDeps {
  newestCard(): Promise<string | null> | string | null // the newest disk clean-up card in EVANI AI's chat (its item id)
  projectOk(projectId: string): boolean // a project (or Evani.App's own place) this phone may see
  once(id: string): boolean // false: that confirm was already carried out
  read(r: DiskRead): Promise<unknown> | unknown
  act(op: DiskOp): Promise<unknown> | unknown
}

async function cardOpen(cardId: string, d: DiskCardDeps, refuse: (why: string) => never): Promise<void> {
  const newest = await d.newestCard()
  if (!newest || newest !== cardId) refuse(DISK_WORDS.gone)
}

export async function runDiskRead(cardId: string, r: DiskRead, d: DiskCardDeps, refuse: (why: string) => never): Promise<unknown> {
  await cardOpen(cardId, d, refuse)
  if (r.kind === 'list' && !d.projectOk(r.projectId)) refuse(DISK_WORDS.notHere)
  return d.read(r)
}

export async function runDiskOp(cardId: string, op: DiskOp, d: DiskCardDeps, refuse: (why: string) => never): Promise<unknown> {
  await cardOpen(cardId, d, refuse)
  if ('projectId' in op && !d.projectOk(op.projectId)) refuse(DISK_WORDS.notHere)
  if (op.kind === 'delete' && !d.once(`${op.confirmId}:${op.projectId}`)) refuse(DISK_WORDS.twice)
  if (op.kind === 'tools-run' && !d.once(`${op.confirmId}:tool:${op.previewId}`)) refuse(DISK_WORDS.twice)
  return d.act(op)
}

// The phone: one id per press of the confirm (a delete across projects sends one call per project, all with it).
export function newConfirmId(random: (n: number) => Uint8Array): string {
  return Array.from(random(16), (b) => b.toString(16).padStart(2, '0')).join('')
}

// What you do to an email in the Mail tab shows at once and is never lost (src/main/mailOutboxCore.ts
// carries it to the mailbox; MailPanel.tsx shows it). Pure; tests/mail-outbox.test.mjs.
//
// Archive, move, delete (to Trash), mark read or unread, flag: each is tried at once. When the mailbox
// can't be reached it is kept, shown on the row as "Waiting to …", and tried again until it has gone
// through (also after Evani.App was restarted). Refused for good, the row says "Couldn't …" with Try
// again. Deleting for good and folder changes are never kept for later: they can't be undone, so they
// either happen now or say plainly that they didn't.

export type MailOutboxKind = 'move' | 'archive' | 'trash' | 'seen' | 'unseen' | 'flag' | 'unflag'

// An action kept for an email: on its row in the list.
export interface MailPending {
  id: string
  kind: MailOutboxKind
  state: 'waiting' | 'failed' // waiting: tried again by itself. failed: refused; waits for Try again or "leave it".
  why?: string // failed: the mailbox's reason, in words
}

// What the Mail tab gets back when an action was kept for later instead of done.
export interface MailPendingAnswer {
  ok: true
  pending: true
  note: string
  count: number
}
export const isPendingAnswer = (v: unknown): v is MailPendingAnswer => !!v && typeof v === 'object' && (v as MailPendingAnswer).pending === true

// What the Mail tab asks about an account's kept actions (the folder that is showing).
export interface MailOutboxState {
  waiting: number // emails with something still to do, in any folder of the account
  failed: number // emails whose action was refused and waits for Try again or "leave it"
  marks: (MailPending & { uid: number })[] // this folder: one mark per email
  notices: string[] // lines to show once (an action dropped because its folder was rebuilt)
}
// The same, read safely from whatever came back (a test page answers unknown calls with an empty list).
export function outboxStateOf(v: unknown): MailOutboxState {
  const x = (v && typeof v === 'object' ? v : {}) as Partial<MailOutboxState>
  return {
    waiting: Number(x.waiting) > 0 ? Number(x.waiting) : 0,
    failed: Number(x.failed) > 0 ? Number(x.failed) : 0,
    marks: Array.isArray(x.marks) ? x.marks.filter((m) => m && Number.isInteger(m.uid) && typeof m.kind === 'string') : [],
    notices: Array.isArray(x.notices) ? x.notices.filter((n) => typeof n === 'string' && n) : []
  }
}

// A row's marks brought level with what is kept now: set where something waits, taken off where nothing does.
export function applyMarks<T extends { uid: number; seen: boolean; flagged?: boolean; pending?: MailPending }>(rows: T[], marks: MailOutboxState['marks']): T[] {
  const by = new Map(marks.map((m) => [m.uid, m]))
  let changed = false
  const out = rows.map((row) => {
    const m = by.get(row.uid)
    if (!m) {
      if (!row.pending) return row
      changed = true
      const { pending: _gone, ...rest } = row
      return rest as T
    }
    if (row.pending && row.pending.id === m.id && row.pending.state === m.state && row.pending.why === m.why) return row
    changed = true
    const pending: MailPending = { id: m.id, kind: m.kind, state: m.state, ...(m.why ? { why: m.why } : {}) }
    return { ...(m.state === 'waiting' ? withPending(row, m.kind) : row), pending }
  })
  return changed ? out : rows
}

// The three things an action can change about an email. A newer action of the same class replaces an
// older one still waiting (archived, then deleted instead: only the delete is done).
export type MailOutboxClass = 'place' | 'read' | 'flag'
export const outboxClass = (kind: MailOutboxKind): MailOutboxClass => (kind === 'seen' || kind === 'unseen' ? 'read' : kind === 'flag' || kind === 'unflag' ? 'flag' : 'place')
// Does it take the email out of the folder it is in?
export const leavesFolder = (kind: MailOutboxKind): boolean => outboxClass(kind) === 'place'

const DOING: Record<MailOutboxKind, string> = {
  archive: 'archive',
  trash: 'delete',
  move: 'move',
  seen: 'mark as read',
  unseen: 'mark as unread',
  flag: 'flag',
  unflag: 'take the flag off'
}
// The small mark on a row: "Waiting to archive" / "Couldn’t archive".
export const pendingLabel = (kind: MailOutboxKind, state: MailPending['state']): string => `${state === 'failed' ? 'Couldn’t' : 'Waiting to'} ${DOING[kind]}`
// Its tooltip while waiting.
export const PENDING_TITLE = 'Evani.App couldn’t reach the mailbox. It will do this as soon as the connection is back.'
// The line shown once when an action was kept.
export const pendingNote = (kind: MailOutboxKind, count: number): string =>
  `Evani.App couldn’t reach the mailbox just now. It will ${DOING[kind]} ${count === 1 ? 'this email' : `these ${count} emails`} as soon as the connection is back.`
// "· 2 changes waiting for the connection" (the list's "last updated" line).
export const waitingText = (count: number): string => (count > 0 ? `${count} ${count === 1 ? 'change' : 'changes'} waiting for the connection` : '')
// An action dropped because its folder was rebuilt on the mail server meanwhile (never done on another email).
export const droppedRebuiltNote = (kind: MailOutboxKind, count: number): string =>
  `Evani.App didn’t ${DOING[kind]} ${count === 1 ? 'an email' : `${count} emails`}: the folder was rebuilt on the mail server while that was waiting. Please do it again.`
// A waiting delete that would now be for good (the folder turned out to be Trash): never done by itself.
export const FOREVER_NOT_KEPT = 'This would now delete it for good, so Evani.App didn’t do it by itself. Delete it again if you want that.'
export const GAVE_UP_LINE = 'Evani.App couldn’t reach the mailbox for 7 days.'

// Rows taken off the list at once (archived, deleted, moved) are put back where they were when the action
// turned out not to be done yet. before: the list as it was; now: the list as it is; back: the numbers to put back.
// Rows that arrived meanwhile keep their places.
export function restoreRows<T extends { uid: number }>(before: T[], now: T[], back: number[]): T[] {
  const want = new Set(back)
  const have = new Set(now.map((r) => r.uid))
  const missing = before.filter((r) => want.has(r.uid) && !have.has(r.uid))
  if (!missing.length) return now
  const out = [...now]
  for (const r of missing) {
    // After the nearest earlier row of the old list that is still listed (else at the top).
    const at = before.indexOf(r)
    let place = 0
    for (let i = at - 1; i >= 0; i--) {
      const j = out.findIndex((x) => x.uid === before[i].uid)
      if (j >= 0) {
        place = j + 1
        break
      }
    }
    if (place === 0) {
      // Nothing above it is listed any more: before the first row of the old list that is (so new arrivals stay on top).
      const firstOld = out.findIndex((x) => before.some((b) => b.uid === x.uid))
      place = firstOld >= 0 ? firstOld : out.length
    }
    out.splice(place, 0, r)
  }
  return out
}

// The row as it should show while its action waits: the read or flag mark as you set it.
export function withPending<T extends { seen: boolean; flagged?: boolean }>(row: T, kind: MailOutboxKind): T {
  if (kind === 'seen' || kind === 'unseen') return { ...row, seen: kind === 'seen' }
  if (kind === 'flag' || kind === 'unflag') return { ...row, flagged: kind === 'flag' }
  return row
}

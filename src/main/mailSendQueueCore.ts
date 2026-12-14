// Evani.Mail's Undo send and Send later (no Electron): emails waiting to go, per account.
//
// An email you send waits here for its undo time (a few seconds) or until the time you picked
// for Send later, then goes through the Mail service's own send. Undo (or Edit) takes it back out
// before then and hands the draft back to the composer.
//
// It is kept in its own file beside the outbox, `<account cache>/sendqueue.json`, because unlike
// outbox.json (which holds no mail text) it has to keep the whole draft until it goes, through a
// restart too: an email whose time passed while Evani.App was closed goes when it next starts.
// The file holds only emails you sent from the Mail tab; a missing or broken file is an empty queue.

import fs from 'node:fs'
import path from 'node:path'
import type { MailDraft } from '../shared/mail'
import type { MailQueuedView } from '../shared/mailCompose'

export interface QueuedSend {
  id: string
  projectId: string
  accountId: string
  draft: MailDraft
  at: number // when it goes
  undo: boolean // an Undo send wait (seconds), not a Send later
  created: number
  tries?: number
  problem?: string // the last try failed: why
  savedToSent?: boolean // set once sent: a copy went into the Sent folder
}

export interface SendQueueDeps {
  file: (accountId: string) => string // where the account's queue is kept
  send: (item: QueuedSend) => Promise<void> // the Mail service's send (already confirmed)
  // An email went, or a try failed (it stays, with its problem, and is tried again later).
  told?: (item: QueuedSend, outcome: 'sent' | 'failed') => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  log?: (line: string) => void
}

export const RETRY_MS = 60_000 // a failed try goes again a minute later
export const MAX_TRIES = 5 // then it waits for you (Send now, or Edit)
const LONGEST_TIMER = 3600_000 // timers are re-armed at least hourly (setTimeout's own limit is ~24 days)

export const queueView = (q: QueuedSend): MailQueuedView => ({
  id: q.id,
  accountId: q.accountId,
  to: [q.draft.to, q.draft.cc].filter((s) => String(s ?? '').trim()).join(', '),
  subject: String(q.draft.subject ?? ''),
  at: q.at,
  undo: q.undo,
  ...(q.problem ? { problem: q.problem } : {})
})

function readFile(file: string): QueuedSend[] {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { items?: unknown }
    return (Array.isArray(j.items) ? j.items : []).filter(
      (x): x is QueuedSend =>
        !!x && typeof x === 'object' && typeof (x as QueuedSend).id === 'string' && typeof (x as QueuedSend).accountId === 'string' && Number.isFinite((x as QueuedSend).at) && !!(x as QueuedSend).draft
    )
  } catch {
    return [] // none yet (or unreadable: nothing waiting)
  }
}

export function createSendQueue(d: SendQueueDeps) {
  const now = d.now ?? Date.now
  const setTimer = d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = d.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout))
  const queues = new Map<string, QueuedSend[]>() // accountId → items
  const going = new Set<string>() // ids being sent right now
  let timer: unknown = null

  const list = (accountId: string): QueuedSend[] => {
    let q = queues.get(accountId)
    if (!q) {
      q = readFile(d.file(accountId))
      queues.set(accountId, q)
    }
    return q
  }
  const save = (accountId: string): void => {
    const file = d.file(accountId)
    const items = list(accountId)
    try {
      if (!items.length) {
        fs.rmSync(file, { force: true })
        return
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 1))
      fs.renameSync(tmp, file)
    } catch (e) {
      d.log?.(`[mail] couldn't save the send queue: ${(e as Error).message}`)
    }
  }

  const arm = (): void => {
    if (timer !== null) clearTimer(timer)
    timer = null
    let next = Infinity
    for (const q of queues.values()) for (const x of q) if (!going.has(x.id) && (x.tries ?? 0) < MAX_TRIES) next = Math.min(next, x.at)
    if (next === Infinity) return
    timer = setTimer(() => {
      timer = null
      void due()
    }, Math.max(0, Math.min(LONGEST_TIMER, next - now())))
  }

  async function go(item: QueuedSend): Promise<boolean> {
    if (going.has(item.id)) return false
    going.add(item.id)
    try {
      await d.send(item)
      const q = list(item.accountId)
      const i = q.findIndex((x) => x.id === item.id)
      if (i >= 0) q.splice(i, 1)
      save(item.accountId)
      d.told?.(item, 'sent')
      return true
    } catch (e) {
      item.tries = (item.tries ?? 0) + 1
      item.problem = (e as Error).message || 'It couldn’t be sent.'
      item.at = now() + RETRY_MS
      save(item.accountId)
      d.told?.(item, 'failed')
      return false
    } finally {
      going.delete(item.id)
    }
  }

  async function due(): Promise<void> {
    const t = now()
    const ready = [...queues.values()].flat().filter((x) => x.at <= t && !going.has(x.id) && (x.tries ?? 0) < MAX_TRIES)
    for (const x of ready) await go(x)
    arm()
  }

  return {
    // Load the queues of these accounts (at start) and send what is overdue.
    start(accountIds: string[]): void {
      for (const id of accountIds) list(id)
      void due()
    },
    add(item: Omit<QueuedSend, 'created'>): MailQueuedView {
      const full: QueuedSend = { ...item, created: now() }
      const q = list(item.accountId)
      // The same draft sent again (or rescheduled) replaces its earlier place in the queue.
      const mid = item.draft.messageId
      if (mid) for (let i = q.length - 1; i >= 0; i--) if (q[i].draft.messageId === mid && !going.has(q[i].id)) q.splice(i, 1)
      q.push(full)
      save(item.accountId)
      arm()
      return queueView(full)
    },
    // Undo / Edit: take it out before it goes, and get its draft back. null: it already went (or is going).
    take(accountId: string, id: string): QueuedSend | null {
      if (going.has(id)) return null
      const q = list(accountId)
      const i = q.findIndex((x) => x.id === id)
      if (i < 0) return null
      const [item] = q.splice(i, 1)
      save(accountId)
      arm()
      return item
    },
    async sendNow(accountId: string, id: string): Promise<boolean> {
      const item = list(accountId).find((x) => x.id === id)
      if (!item) return false
      item.tries = 0
      const sent = await go(item)
      arm()
      return sent
    },
    views(accountId: string): MailQueuedView[] {
      return list(accountId)
        .slice()
        .sort((x, y) => x.at - y.at)
        .map(queueView)
    },
    // An account removed: its waiting emails go with it.
    forget(accountId: string): void {
      queues.set(accountId, [])
      save(accountId)
      queues.delete(accountId)
      arm()
    },
    stop(): void {
      if (timer !== null) clearTimer(timer)
      timer = null
    }
  }
}

export type SendQueue = ReturnType<typeof createSendQueue>

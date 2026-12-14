// The Mail tab's outbox, without Electron (mail.ts wires it up; tests/mail-outbox.test.mjs).
//
// What you do to an email in the Mail tab (archive, move, delete to Trash, mark read or unread, flag)
// comes through here on its way to the mail service (mailCore.ts):
//   - tried at once. Done: the service's own answer, as before.
//   - the mailbox can't be reached (no connection, the server not answering): the action is KEPT, in a
//     small file in the account's own data folder (mail-data/cache/<id>/outbox.json, which agents
//     can't reach), and the tab is told "pending". It is tried again by itself: after 5 s, 15 s, 45 s,
//     2 min, then every 5 min, and at once whenever the account answers anything; also after
//     Evani.App was restarted. Nothing runs while nothing is waiting.
//   - anything else going wrong at the first try (a wrong folder, the sign-in refused) is said at
//     once, as before. Going wrong on a later try, the action stays as "couldn't …" with its reason,
//     until Try again or "leave it". Nothing is ever dropped without saying so, except an email that
//     has left the folder meanwhile (moved or deleted somewhere else): there is nothing left to do.
//   - an action whose folder was rebuilt on the mail server while it waited is never done (its number
//     now names another email): it is dropped, with one plain line.
// Never kept for later: deleting for good, emptying a folder, folder changes (they can't be undone).
// Agents' mail tools don't come through here: they call the service and get its error themselves.
// Only numbers, folder paths and times are saved: never an address, a subject or any text of an email.

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { writeFileAtomicSync } from './atomicWriteCore'
import { MailNetError } from './mailNetCore'
import { ImapError } from './mailImapCore'
import { CloudflareError } from './mailCloudflareCore'
import { MailProblem, type MailService } from './mailCore'
import { needsConfirm, type MailAccount, type MailActionResult, type MailListPage } from '../shared/mail'
import { sameEdition } from '../shared/mailIdentity'
import { MAIL_GONE_LINE } from '../shared/mailOpen'
import {
  droppedRebuiltNote,
  FOREVER_NOT_KEPT,
  GAVE_UP_LINE,
  outboxClass,
  pendingNote,
  withPending,
  type MailOutboxKind,
  type MailPending,
  type MailPendingAnswer
} from '../shared/mailOutbox'

export const OUTBOX_RETRY_MS = [5_000, 15_000, 45_000, 120_000, 300_000]
export const OUTBOX_GIVE_UP_MS = 7 * 24 * 3600_000
const KINDS: MailOutboxKind[] = ['move', 'archive', 'trash', 'seen', 'unseen', 'flag', 'unflag']

export interface OutboxAction {
  kind: MailOutboxKind
  folder: string
  uids: number[]
  dest?: string // move: where to
  edition?: number // the folder's edition the numbers came from (src/shared/mailIdentity.ts)
}

interface OutboxEntry extends OutboxAction {
  id: string
  at: number // when you did it
  tries: number
  nextAt: number // not tried again before this
  state: 'waiting' | 'failed'
  why?: string
}

export interface OutboxMark extends MailPending {
  uid: number
}

export interface OutboxDeps {
  service: Pick<MailService, 'move' | 'archive' | 'trash' | 'setSeen' | 'setFlagged' | 'deletesForGood'>
  account: (accountId: string) => MailAccount | undefined // nothing: the account was removed
  accountIds: () => string[] // every account that may have something kept (read at resume())
  file: (accountId: string) => string
  now?: () => number
  onChange?: (accountId: string) => void // what is kept for this account changed: the Mail tab reads its marks again
  log?: (line: string) => void
  retryMs?: number[]
  timers?: boolean // false: nothing is tried by itself (tests call retryNow)
  settleMs?: number // right after a failed try (this long), a new action waits behind the others without another try (default 5 s)
}

// The mailbox couldn't be reached at all (as opposed to: it answered, and said no).
export function isConnectionFailure(e: unknown): boolean {
  if (e instanceof MailNetError) return e.kind !== 'refused-plain'
  if (e instanceof MailProblem) return e.kind === 'connect'
  if (e instanceof CloudflareError) return e.kind === 'network' || e.kind === 'server'
  if (e instanceof ImapError) return e.kind === 'bye'
  return false
}

export function createMailOutbox(d: OutboxDeps) {
  const now = d.now ?? Date.now
  const retryMs = d.retryMs?.length ? d.retryMs : OUTBOX_RETRY_MS
  const settleMs = d.settleMs ?? 5000
  const delay = (tries: number): number => retryMs[Math.min(Math.max(tries, 1), retryMs.length) - 1]
  const books = new Map<string, OutboxEntry[]>() // per account, in the order the actions were made
  const timers = new Map<string, NodeJS.Timeout>()
  const draining = new Map<string, Promise<void>>()
  const notices = new Map<string, string[]>()
  const lastFail = new Map<string, number>() // when the mailbox last couldn't be reached
  // May the mailbox's next answer start a try at once (kick)? Not again after one such try couldn't reach
  // it either (it answers reads but not changes: the usual waits apply), until it was seen unreachable again.
  const spent = new Set<string>()
  let stopped = false

  const cleanEntry = (e: any): OutboxEntry | null => {
    if (!e || typeof e !== 'object' || !KINDS.includes(e.kind)) return null
    const uids = (Array.isArray(e.uids) ? e.uids : []).map(Number).filter((u: number) => Number.isInteger(u) && u > 0)
    if (!uids.length || typeof e.folder !== 'string' || !e.folder) return null
    if (e.kind === 'move' && (typeof e.dest !== 'string' || !e.dest)) return null
    return {
      id: String(e.id || randomBytes(6).toString('hex')),
      kind: e.kind,
      folder: e.folder,
      uids,
      ...(typeof e.dest === 'string' && e.dest ? { dest: e.dest } : {}),
      ...(Number(e.edition) > 0 ? { edition: Number(e.edition) } : {}),
      at: Number(e.at) || now(),
      tries: Math.max(0, Number(e.tries) || 0),
      nextAt: Number(e.nextAt) || 0,
      state: e.state === 'failed' ? 'failed' : 'waiting',
      ...(typeof e.why === 'string' && e.why ? { why: e.why.slice(0, 400) } : {})
    }
  }
  const entries = (accountId: string): OutboxEntry[] => {
    let list = books.get(accountId)
    if (list) return list
    list = []
    try {
      const saved = JSON.parse(fs.readFileSync(d.file(accountId), 'utf8'))
      for (const e of Array.isArray(saved?.entries) ? saved.entries : []) {
        const clean = cleanEntry(e)
        if (clean) list.push(clean)
      }
    } catch {
      // nothing kept (or a damaged file: nothing that can be read)
    }
    books.set(accountId, list)
    return list
  }
  const save = (accountId: string): void => {
    const list = entries(accountId)
    try {
      if (list.length) {
        fs.mkdirSync(path.dirname(d.file(accountId)), { recursive: true })
        writeFileAtomicSync(d.file(accountId), JSON.stringify({ v: 1, entries: list }))
      }
      else fs.rmSync(d.file(accountId), { force: true })
    } catch (e) {
      d.log?.(`[mail] couldn't save the actions that are waiting: ${(e as Error).message}`)
    }
  }
  const told = (accountId: string): void => {
    try {
      d.onChange?.(accountId)
    } catch {
      // only a nudge to the window
    }
  }
  const waiting = (accountId: string): OutboxEntry[] => entries(accountId).filter((e) => e.state === 'waiting')

  // The next try, by itself: one timer per account, only while something is waiting. Actions go in
  // order, so the first one waiting decides when.
  const schedule = (accountId: string, atLeastMs = 0): void => {
    const had = timers.get(accountId)
    if (had) clearTimeout(had)
    timers.delete(accountId)
    if (stopped || d.timers === false) return
    const first = waiting(accountId)[0]
    if (!first) return
    const t = setTimeout(
      () => {
        timers.delete(accountId)
        void drain(accountId)
      },
      Math.max(10, atLeastMs, first.nextAt - now())
    )
    t.unref?.()
    timers.set(accountId, t)
  }

  const perform = async (a: MailAccount, e: OutboxAction): Promise<MailActionResult | undefined> => {
    switch (e.kind) {
      case 'archive':
        return d.service.archive(a, e.folder, e.uids, e.edition)
      case 'trash':
        return d.service.trash(a, e.folder, e.uids, false, e.edition)
      case 'move':
        await d.service.move(a, e.folder, e.uids, String(e.dest), e.edition)
        return undefined
      case 'seen':
      case 'unseen':
        await d.service.setSeen(a, e.folder, e.uids, e.kind === 'seen', e.edition)
        return undefined
      case 'flag':
      case 'unflag':
        await d.service.setFlagged(a, e.folder, e.uids, e.kind === 'flag', e.edition)
        return undefined
    }
  }

  // A delete that would be for good is never kept for later: only one known to go to Trash.
  const canKeep = (a: MailAccount, e: OutboxAction): boolean => e.kind !== 'trash' || d.service.deletesForGood(a, e.folder) === false

  // A newer action of the same class (place, read mark, flag) takes the place of an older one kept for the
  // same email: archived, then deleted instead while that was still waiting, only the delete is done.
  const supersede = (accountId: string, act: OutboxAction): void => {
    const list = entries(accountId)
    const cls = outboxClass(act.kind)
    let changed = false
    for (const e of [...list]) {
      if (e.folder !== act.folder || outboxClass(e.kind) !== cls || !e.uids.some((u) => act.uids.includes(u))) continue
      e.uids = e.uids.filter((u) => !act.uids.includes(u))
      if (!e.uids.length) list.splice(list.indexOf(e), 1)
      changed = true
    }
    if (changed) save(accountId)
  }

  const keep = (a: MailAccount, act: OutboxAction): MailPendingAnswer => {
    const list = entries(a.id)
    supersede(a.id, act)
    list.push({ id: randomBytes(6).toString('hex'), ...act, at: now(), tries: 1, nextAt: now() + delay(1), state: 'waiting' })
    lastFail.set(a.id, now())
    spent.delete(a.id)
    save(a.id)
    schedule(a.id)
    told(a.id)
    d.log?.(`[mail] the mailbox of ${a.id} couldn't be reached: an action is kept and will be tried again`)
    return { ok: true, pending: true, note: pendingNote(act.kind, act.uids.length), count: act.uids.length }
  }

  // Everything waiting for this account, oldest first, until one can't reach the mailbox.
  // force: now, whatever each one's own "not before" time says.
  function drain(accountId: string, force = false): Promise<void> {
    const going = draining.get(accountId)
    if (going) return going
    const p = run(accountId, force).finally(() => draining.delete(accountId))
    draining.set(accountId, p)
    return p
  }
  async function run(accountId: string, force: boolean): Promise<void> {
    const list = entries(accountId)
    const a = d.account(accountId)
    if (!a) {
      // The account was removed from Evani.App: what was kept for it goes with it.
      if (list.length) {
        list.length = 0
        save(accountId)
      }
      return
    }
    let changed = false // something to save
    let shown = false // what a row shows changed (its mark came off, or turned into "couldn't …"): the tab is told
    const remove = (e: OutboxEntry) => {
      const i = list.indexOf(e)
      if (i >= 0) list.splice(i, 1)
      changed = shown = true
    }
    for (let guard = 0; guard < 10_000; guard++) {
      const e = list.find((x) => x.state === 'waiting')
      if (!e || stopped) break
      if (!force && e.nextAt > now()) break
      if (now() - e.at > OUTBOX_GIVE_UP_MS) {
        e.state = 'failed'
        e.why = GAVE_UP_LINE
        changed = shown = true
        continue
      }
      try {
        const r = await perform(a, e)
        if (r && needsConfirm(r)) {
          e.state = 'failed'
          e.why = FOREVER_NOT_KEPT
          changed = shown = true
        } else remove(e)
      } catch (err) {
        if (isConnectionFailure(err)) {
          e.tries++
          e.nextAt = now() + delay(e.tries)
          lastFail.set(accountId, now())
          changed = true
          break // the others would not get through either
        }
        if (err instanceof MailProblem && err.kind === 'gone' && err.message === MAIL_GONE_LINE) {
          // One of them has left the folder meanwhile (nothing was changed). One alone: there is nothing
          // left to do. Several: each is tried by itself, so the others still go through.
          // Only the mailbox's own "that email has gone" counts: anything else that is gone (the folder
          // it was to move to) is a refusal, said on the row below.
          const i = list.indexOf(e)
          const singles: OutboxEntry[] = e.uids.length > 1 ? e.uids.map((u) => ({ ...e, id: randomBytes(6).toString('hex'), uids: [u], tries: 0, nextAt: 0 })) : []
          list.splice(i, 1, ...singles)
          changed = shown = true
          continue
        }
        if (err instanceof MailProblem && err.kind === 'rebuilt') {
          remove(e)
          notices.set(accountId, [...(notices.get(accountId) ?? []), droppedRebuiltNote(e.kind, e.uids.length)])
          continue
        }
        e.state = 'failed'
        e.why = String((err as Error)?.message ?? err).slice(0, 400)
        changed = shown = true
      }
    }
    if (changed) save(accountId)
    // A try that merely couldn't reach the mailbox again changes nothing a row shows: the tab is not told.
    if (shown) told(accountId)
    schedule(accountId)
  }

  return {
    // An action from the Mail tab. Done: the service's answer (nothing for a move, a read mark or a flag).
    // Kept for later: { ok, pending: true, note }. Anything else: thrown, as the service throws it.
    async submit(a: MailAccount, action: OutboxAction): Promise<MailActionResult | MailPendingAnswer | undefined> {
      const act: OutboxAction = {
        kind: action.kind,
        folder: action.folder,
        uids: [...new Set(action.uids)],
        ...(action.dest ? { dest: action.dest } : {}),
        ...(action.edition ? { edition: action.edition } : {})
      }
      if (!KINDS.includes(act.kind)) throw new MailProblem('input', 'That can’t be done from here.')
      const hadKept = entries(a.id).length
      supersede(a.id, act)
      // Earlier actions are still waiting: they go first (their order matters). If the mailbox still can't
      // be reached, this one waits behind them (no second try right after one that just failed).
      if (waiting(a.id).length && canKeep(a, act)) {
        if (now() - (lastFail.get(a.id) ?? 0) >= settleMs) await drain(a.id, true)
        if (waiting(a.id).length) return keep(a, act)
      }
      try {
        const out = await perform(a, act)
        if (entries(a.id).length !== hadKept) told(a.id) // an older kept action was replaced by this one
        return out
      } catch (e) {
        if (!isConnectionFailure(e) || !canKeep(a, act)) throw e
        return keep(a, act)
      }
    },
    // What is kept for a folder's emails: one mark per email (a place change before a read mark or a flag).
    marks(accountId: string, folder: string): OutboxMark[] {
      const order = { place: 0, read: 1, flag: 2 }
      const byUid = new Map<number, { e: OutboxEntry; rank: number }>()
      for (const e of entries(accountId)) {
        if (e.folder !== folder) continue
        const rank = order[outboxClass(e.kind)]
        for (const uid of e.uids) {
          const had = byUid.get(uid)
          if (!had || rank < had.rank) byUid.set(uid, { e, rank })
        }
      }
      return [...byUid.entries()].map(([uid, { e }]) => ({ uid, id: e.id, kind: e.kind, state: e.state, ...(e.why ? { why: e.why } : {}) }))
    },
    // A list page with those marks on its rows; a read mark or flag still waiting shows as you set it.
    decorate(a: MailAccount, page: MailListPage): MailListPage {
      const mine = entries(a.id).filter((e) => e.folder === page.folder && sameEdition(e.edition, page.edition))
      if (!mine.length) return page
      const marks = new Map(this.marks(a.id, page.folder).map((m) => [m.uid, m]))
      return {
        ...page,
        items: page.items.map((item) => {
          const m = marks.get(item.uid)
          if (!m || !mine.some((e) => e.id === m.id)) return item
          let row = item
          for (const e of mine) if (e.state === 'waiting' && e.uids.includes(item.uid)) row = withPending(row, e.kind)
          return { ...row, pending: { id: m.id, kind: m.kind, state: m.state, ...(m.why ? { why: m.why } : {}) } }
        })
      }
    },
    // How many emails have something waiting (not the failed ones: those wait for you).
    count: (accountId: string): number => waiting(accountId).reduce((n, e) => n + e.uids.length, 0),
    // How many emails have something that was refused and waits for Try again or "leave it".
    failed: (accountId: string): number =>
      entries(accountId)
        .filter((e) => e.state === 'failed')
        .reduce((n, e) => n + e.uids.length, 0),
    // Lines to show once (an action dropped because its folder was rebuilt).
    takeNotices(accountId: string): string[] {
      const out = notices.get(accountId) ?? []
      notices.delete(accountId)
      return out
    },
    // "Try again" on a row that says "couldn't …".
    async retry(accountId: string, id: string): Promise<void> {
      const e = entries(accountId).find((x) => x.id === id)
      if (!e) return
      e.state = 'waiting'
      delete e.why
      e.tries = 0
      e.nextAt = 0
      save(accountId)
      await drain(accountId, true)
    },
    // "Leave it": the action is let go; the email stays as it is in the mailbox.
    forget(accountId: string, id: string): void {
      const list = entries(accountId)
      const i = list.findIndex((x) => x.id === id)
      if (i < 0) return
      list.splice(i, 1)
      save(accountId)
      told(accountId)
      schedule(accountId)
    },
    // Try everything that is waiting now (one account, or all that have something).
    async retryNow(accountId?: string): Promise<void> {
      for (const id of accountId ? [accountId] : [...books.keys()]) if (waiting(id).length) await drain(id, true)
    },
    // The account just answered something (a list, the live check): what waits for it is tried at once.
    // If that try can't reach the mailbox either, later answers don't start another (the usual waits
    // apply) until the mailbox was seen unreachable again (lost) or a new action was kept.
    async kick(accountId: string): Promise<void> {
      if (!books.has(accountId) || !waiting(accountId).length || spent.has(accountId)) return
      spent.add(accountId)
      await drain(accountId, true)
      if (!waiting(accountId).length) spent.delete(accountId)
    },
    // The account couldn't be reached just now (a list or the live check failed): its next answer may start a try at once.
    lost(accountId: string): void {
      spent.delete(accountId)
    },
    // After Evani.App starts: what was kept before is read back, and tried again shortly.
    resume(firstTryMs = 3000): void {
      for (const id of d.accountIds()) if (waiting(id).length) schedule(id, firstTryMs)
    },
    // An account removed from Evani.App: nothing is kept for it any more.
    forgetAccount(accountId: string): void {
      const t = timers.get(accountId)
      if (t) clearTimeout(t)
      timers.delete(accountId)
      books.set(accountId, [])
      save(accountId)
      books.delete(accountId)
      notices.delete(accountId)
      spent.delete(accountId)
    },
    stop(): void {
      stopped = true
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    }
  }
}

export type MailOutbox = ReturnType<typeof createMailOutbox>

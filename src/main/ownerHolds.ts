// The holds the owner gave in his own messages, kept for good in cards/owner-holds.json in Evani.App's data folder
// (ownerHoldsCore.ts says what counts). Fed only by ownerSaid.ts rememberOwnerSaid (his own words, from
// ownerWordIntake.ts), by his earlier messages in the project's saved chats when CEO mode is switched on
// (importOwnerHoldsFor), and lifted only by his own answer on the "old holds" card (ownerOldHoldsAnswered); read by CEO
// mode (askUserControl.ts, attention.ts, moneyGuard.ts) so his holds are never released for him.
// CEO mode reads the holds kept for the project (ownerHoldsKnown); when the file can't be read, or his earlier messages
// in the project couldn't be read in (a damaged saved chat, a read-in that threw: the eighth review's MF5), it counts
// the project as holding (null, fail closed) until a later read-in works or he answers the "old holds" card. That card
// (the third review's M4) is raised only while holds of his are kept there or couldn't be read, so he can lift them with
// his own click; until he does, they hold.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { clearOwnerHolds, holdsOf, importOwnerHolds, keepOwnerHold, parseHoldsKnown, parseOwnerHolds, standInHoldText, type OwnerHold } from './ownerHoldsCore'
import { readEngineHistoryChecked } from './chatEngineHistory'
import type { ChatItem } from '../shared/types'

const log = (line: string) => console.log(`[owner's holds] ${line}`)

let file: string | null | undefined
/** Tests: where the holds are saved (null: nowhere). */
export function setOwnerHoldsFile(f: string | null): void {
  file = f
  list = null
  known = null
  unread = null
  unreadable = false
}
function theFile(): string | null {
  if (file !== undefined) return file
  try {
    return path.join(app.getPath('userData'), 'cards', 'owner-holds.json')
  } catch {
    return null
  }
}

let list: OwnerHold[] | null = null
// When each project's holds became known (his own answer on the "old holds" card).
let known: Record<string, number> | null = null
// The projects whose earlier holds couldn't be read in, and when (kept in the same file, so a restart keeps them).
let unread: Record<string, number> | null = null
let unreadable = false
function load(): void {
  if (list && known && unread) return
  const f = theFile()
  try {
    const raw = f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
    list = parseOwnerHolds(raw)
    known = parseHoldsKnown(raw)
    unread = parseHoldsKnown({ known: (raw as { unread?: unknown } | null)?.unread })
  } catch (e) {
    // A damaged file: CEO mode counts every project as holding until a good one is written (fail closed).
    unreadable = true
    log(`couldn't read the owner's holds: ${(e as Error).message}`)
    list = []
    known = {}
    unread = {}
  }
}
function theUnread(): Record<string, number> {
  load()
  return unread!
}
function theList(): OwnerHold[] {
  load()
  return list!
}
function theKnown(): Record<string, number> {
  load()
  return known!
}

let timer: ReturnType<typeof setTimeout> | null = null
function save(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    const f = theFile()
    if (!f || unreadable) return // never overwrite a file it couldn't read: his holds in it stay
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, holds: theList(), known: theKnown(), unread: theUnread() }))
      fs.renameSync(tmp, f)
    } catch (e) {
      log(`couldn't save the owner's holds: ${(e as Error).message}`)
    }
  }, 250)
  timer.unref?.()
}

/**
 * One of the owner's own messages, or his own answer on a card: kept when it holds something (`force`: it holds by
 * what it answered, a "Not yet" on held work). Called by ownerSaid.ts (his words) and attention.ts / askUserControl.ts
 * (his own card answers and dismissals, the fourth review's M2), never for an answer made for him.
 */
export function rememberOwnerHold(item: { projectId: string; at: number; text: string; question?: string; force?: boolean }): void {
  try {
    const before = theList()
    const next = keepOwnerHold(before, item)
    if (next.length === before.length && next.every((h, i) => h === before[i])) return
    list = next
    save()
  } catch (e) {
    log(`couldn't keep the owner's hold: ${(e as Error).message}`)
  }
}

/**
 * His earlier messages and card answers in the project (the saved chats, his own answered cards), read when CEO mode
 * is switched on: the ones that hold something are kept (M4). It only ever adds holds. `complete` false (his saved
 * chat couldn't be read) or a read-in that throws marks the project's holds unreadable (ownerHoldsKnown: null, the
 * eighth review's MF5) until a later complete read-in or his answer on the "old holds" card.
 */
export function importOwnerHoldsFor(projectId: string, said: readonly { at: number; text: string; question?: string }[], o: { complete?: boolean } = {}): void {
  try {
    const before = theList()
    if (unreadable) return
    const next = importOwnerHolds(before, projectId, said)
    const wasUnread = typeof theUnread()[projectId] === 'number'
    const complete = o.complete !== false
    if (complete && wasUnread) {
      const rest = { ...theUnread() }
      delete rest[projectId]
      unread = rest
    } else if (!complete && !wasUnread) unread = { ...theUnread(), [projectId]: Date.now() }
    if (next.length === before.length && complete === !wasUnread) return
    list = next
    save()
  } catch (e) {
    log(`couldn't read the owner's earlier holds: ${(e as Error).message}`)
    ownerHoldsReadFailed(projectId)
  }
}

/** A card as the read-in needs it (askUserControl.ts's AskRequest): only his own answers count. */
export interface AnsweredCard {
  projectId: string
  state: string
  auto?: unknown
  decidedBy?: string
  answer?: string
  answeredAt?: number
  createdAt: number
  original?: { question?: string }
}

/**
 * His earlier holds in the project, read in when CEO mode is switched on there and its holds aren't known yet
 * (askUserControl.ts askAboutOldHolds, the third review's M4): his own lines in its saved chat and his own answers on its
 * cards. A missing saved chat is no history yet; a damaged or unreadable one, or a read-in that throws, leaves his holds
 * there unknown (ownerHoldsKnown: null, holding; the eighth review's MF5). `read`: the saved chat's reader (tests).
 */
export function readInOwnerHolds(projectId: string, cards: readonly AnsweredCard[], read: (projectId: string) => { items: readonly ChatItem[]; failed: boolean } = readEngineHistoryChecked): void {
  try {
    const said: { at: number; text: string; question?: string }[] = []
    const history = read(projectId)
    for (const item of history.items) {
      // His own lines only, as far as the saved chat tells: never an AI's, a worker's report, a forwarded or brief line.
      if (item.kind !== 'user' || item.fromAi || item.workerReport || item.forwardedFrom || item.brief || typeof item.text !== 'string') continue
      said.push({ at: Number(item.time) || 0, text: item.text })
    }
    for (const r of cards) {
      if (r.projectId !== projectId || r.state !== 'answered' || r.auto || (r.decidedBy && r.decidedBy !== 'user') || !r.answer) continue
      said.push({ at: r.answeredAt ?? r.createdAt, text: r.answer, question: r.original?.question })
    }
    importOwnerHoldsFor(projectId, said, { complete: !history.failed })
  } catch (e) {
    log(`couldn't read in the owner's earlier holds: ${(e as Error).message}`)
    ownerHoldsReadFailed(projectId)
  }
}

/** His earlier holds in the project couldn't be read in: they count as unknown (holding) until a later read-in works. */
export function ownerHoldsReadFailed(projectId: string): void {
  try {
    if (typeof theUnread()[projectId] === 'number') return
    unread = { ...theUnread(), [projectId]: Date.now() }
    save()
  } catch (e) {
    log(`couldn't note that the owner's earlier holds were unreadable: ${(e as Error).message}`)
  }
}

/** Whether the project's earlier holds couldn't be read in (so it counts as holding until he answers or a read works). */
export function ownerHoldsUnread(projectId: string): boolean {
  try {
    return typeof theUnread()[projectId] === 'number'
  } catch {
    return true
  }
}

/** Whether the project's holds are known (his own answer on the "old holds" card). Unreadable: no. */
export function ownerHoldsAreKnown(projectId: string): boolean {
  try {
    const k = theKnown()
    return !unreadable && typeof k[projectId] === 'number'
  } catch {
    return false
  }
}

/**
 * His own answer on the "old holds" card (attention.ts, only his own click): `none` lifts every hold he gave in the
 * project before the card was raised (N5); either way the project's holds are known from now on.
 */
export function ownerOldHoldsAnswered(projectId: string, none: boolean, raisedAt: number, now = Date.now()): void {
  try {
    const before = theList()
    if (unreadable) return
    if (none) list = clearOwnerHolds(before, projectId, raisedAt)
    // "Yes, one still holds" with none of his holds found or kept here: a dated stand-in hold, so the project reads as
    // holding until he lifts it (the fourth review's M2). His holds already kept stand for themselves.
    else if (!holdsOf(before, projectId).length) list = keepOwnerHold(before, { projectId, at: now, text: standInHoldText(raisedAt || now), force: true })
    known = { ...theKnown(), [projectId]: now }
    // His own answer settles earlier holds that couldn't be read in (MF5).
    if (typeof theUnread()[projectId] === 'number') {
      const rest = { ...theUnread() }
      delete rest[projectId]
      unread = rest
    }
    save()
  } catch (e) {
    log(`couldn't keep the owner's answer about his holds: ${(e as Error).message}`)
  }
}

/**
 * The project's kept holds (his words, the ones read in from his earlier messages included), or null when they can't
 * be read, or his earlier messages there couldn't be read in (MF5) (CEO mode: holding, fail closed). Since the owner's
 * design (2026-11-19), holds he never gave don't hold anything: a project with none kept, whose earlier messages were
 * read in, is free, whether or not he has answered the "old holds" card yet.
 */
export function ownerHoldsKnown(projectId: string): string[] | null {
  try {
    const all = theList()
    if (unreadable || typeof theUnread()[projectId] === 'number') return null
    return holdsOf(all, projectId)
  } catch {
    return null
  }
}

/** The project's kept holds as they stand, known or not (for the cards about the same thing); null when unreadable. */
export function ownerHoldsKept(projectId: string): string[] | null {
  try {
    const all = theList()
    return unreadable ? null : holdsOf(all, projectId)
  } catch {
    return null
  }
}

// The owner's own recent words (ownerSaidCore.ts says what counts and how they are checked), kept for a day in
// cards/owner-said.json in Evani.App's data folder so a restart keeps them. Fed only by ownerWordIntake.ts, from the
// places Evani.App itself marks as the owner's; read by thread_resume and thread_archive (threadRepair.ts).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { checkOwnerWords, heldSince, keepOwnerSaid, type OwnerIntent, type OwnerSaid, type OwnerWordsCheck } from './ownerSaidCore'
import { rememberOwnerHold } from './ownerHolds'

const log = (line: string) => console.log(`[owner's word] ${line}`)

let file: string | null | undefined
/** Tests: where the words are saved (null: nowhere). */
export function setOwnerSaidFile(f: string | null): void {
  file = f
  list = null
}
function theFile(): string | null {
  if (file !== undefined) return file
  try {
    return path.join(app.getPath('userData'), 'cards', 'owner-said.json')
  } catch {
    return null
  }
}

let list: OwnerSaid[] | null = null
function theList(): OwnerSaid[] {
  if (list) return list
  const f = theFile()
  try {
    const raw = f ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
    list = Array.isArray(raw?.said) ? raw.said.filter((s: OwnerSaid) => s && typeof s.text === 'string' && typeof s.at === 'number' && s.projectId) : []
  } catch {
    list = []
  }
  return list!
}

let timer: ReturnType<typeof setTimeout> | null = null
function save(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    const f = theFile()
    if (!f) return
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, said: theList() }))
      fs.renameSync(tmp, f)
    } catch (e) {
      log(`couldn't save the owner's recent words: ${(e as Error).message}`)
    }
  }, 250)
  timer.unref?.()
}

/** One of the owner's own messages (only ownerWordIntake.ts calls this, from Evani.App's owner paths). */
export function rememberOwnerSaid(item: Omit<OwnerSaid, 'at'> & { at?: number }): void {
  try {
    const now = Date.now()
    list = keepOwnerSaid(theList(), { ...item, at: item.at ?? now }, now)
    save()
    // A hold in his words is kept for good too (CEO mode never releases it, OWN-13; ownerHolds.ts).
    rememberOwnerHold({ projectId: item.projectId, at: item.at ?? now, text: item.text, ...(item.question ? { question: item.question } : {}) })
  } catch (e) {
    log(`couldn't keep the owner's words: ${(e as Error).message}`)
  }
}

/** The owner's own messages in this project over the last day (his words only), newest last. */
export function ownerSaidTexts(projectId: string): string[] {
  const now = Date.now()
  return theList()
    .filter((s) => s.projectId === projectId && now - s.at <= 24 * 3600_000)
    .map((s) => (s.question ? `${s.text} (to: ${s.question})` : s.text))
}

/** A message of his in this project (or any of these), newer than `after`, that says to hold `intent` (a live run's words taken back)? */
export function ownerHeldSince(projectId: string | readonly string[], intent: OwnerIntent, after: number): { quote: string; at: number } | null {
  return heldSince(theList(), { projectId, intent, after, now: Date.now() })
}

/** Are these the owner's own words asking for this, in this project (or any of these), since `since`? */
export function ownerAsked(projectId: string | readonly string[], words: unknown, intent: OwnerIntent, since?: number): OwnerWordsCheck {
  return checkOwnerWords(theList(), { projectId, words, intent, ...(since !== undefined ? { since } : {}), now: Date.now() })
}

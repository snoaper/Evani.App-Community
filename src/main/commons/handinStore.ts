// The helpers' hand-ins on disk (25 Nov 2026, columns 87, 96, 115 and 116).
//
// A hand-in (round_built, round_reviewed) that is still being checked when its call is answered "recorded, being checked"
// (index.ts inTime) used to live in memory only: Evani.App's restart at 19:11Z dropped three of them (columns 96, 115 and
// 116) with nothing in the ledger, and their authors had been told "recorded". Now each hand-in is written here before
// its checks start, so a "recorded" answer is never given for something that is not on disk, and one Evani.App was
// still checking when it closed is checked again when the flow opens (index.ts resumeHandins). A hand-in that ended
// keeps its last answer here for a day, so a retry of the same call hears how it ended.
//
// One small file per step id: <ledger>/handins/<sha256 of the step id>.json, written whole (writeFileAtomic). A file that
// cannot be read is left alone and skipped.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWriteCore.ts'

export const HANDINS_FOLDER = 'handins'
// How long a finished hand-in's last answer is kept for a retry to hear.
export const HANDIN_KEEP_MS = 24 * 60 * 60_000

export interface HandinAnswer {
  ok: boolean
  code?: string
  words: string
}
export interface HandinEntry {
  v: 1
  step: string
  project: string
  kind: 'build' | 'review'
  // Who handed it in, as Evani.App's own record of the call said: the tab's helper id, and its session's id.
  caller: { agent: string; who: string }
  args: Record<string, unknown>
  // The arguments in their canonical form: the same call again has the same key.
  key: string
  at: string
  // Background tries after the engine answered "busy" (index.ts HANDIN_TRIES).
  tries: number
  // null: still being checked. Otherwise how it ended and when.
  over: { at: string; answer: HandinAnswer } | null
  // The seat's open ask when its call came in (the hand-in binding, commonsMachine.ts handInProblem). Left out (an entry
  // from before it, or a call no ask was open for): the hand-in is refused when it is checked.
  ask?: string
}

export interface HandinStore {
  get(step: string): HandinEntry | null
  // Still being checked (in the order they were handed in).
  pending(): HandinEntry[]
  // Written before it resolves; throws when it could not be written.
  put(entry: HandinEntry): Promise<void>
  // It ended: its last answer is kept (HANDIN_KEEP_MS).
  over(step: string, answer: HandinAnswer): Promise<void>
  // Gone: it ended with its call answered in time, so nothing needs keeping.
  drop(step: string): Promise<void>
}

const fileName = (step: string): string => `${crypto.createHash('sha256').update(step).digest('hex')}.json`

function readEntry(v: unknown): HandinEntry | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const e = v as Record<string, unknown>
  const caller = e.caller as Record<string, unknown> | undefined
  if (e.v !== 1 || typeof e.step !== 'string' || typeof e.project !== 'string' || (e.kind !== 'build' && e.kind !== 'review')) return null
  if (typeof caller !== 'object' || caller === null || typeof caller.agent !== 'string' || caller.agent === '' || typeof caller.who !== 'string') return null
  if (typeof e.args !== 'object' || e.args === null || Array.isArray(e.args) || typeof e.key !== 'string' || typeof e.at !== 'string') return null
  const over = e.over as Record<string, unknown> | null | undefined
  const answer = over && typeof over === 'object' ? (over.answer as Record<string, unknown> | undefined) : undefined
  const overOk = over === null || over === undefined || (typeof over.at === 'string' && typeof answer === 'object' && answer !== null && typeof answer.ok === 'boolean' && typeof answer.words === 'string')
  if (!overOk) return null
  return {
    v: 1,
    step: e.step,
    project: e.project,
    kind: e.kind,
    caller: { agent: caller.agent, who: caller.who },
    args: e.args as Record<string, unknown>,
    key: e.key,
    at: e.at,
    tries: Number.isInteger(e.tries) && (e.tries as number) >= 0 ? (e.tries as number) : 0,
    over: over ? { at: over.at as string, answer: { ok: answer!.ok as boolean, ...(typeof answer!.code === 'string' ? { code: answer!.code } : {}), words: answer!.words as string } } : null,
    ...(typeof e.ask === 'string' && /^ask_[0-9a-f]{32}$/.test(e.ask) ? { ask: e.ask } : {})
  }
}

// Reads the folder once (a few small files; it is made only when a hand-in is written). Finished entries older than
// HANDIN_KEEP_MS are removed as it opens.
export function openHandinStore(ledgerDir: string, now: () => number): HandinStore {
  const dir = path.join(ledgerDir, HANDINS_FOLDER)
  const entries = new Map<string, HandinEntry>()
  let names: string[] = []
  try {
    names = fs.readdirSync(dir).filter((n) => /^[0-9a-f]{64}\.json$/.test(n))
  } catch {
    names = []
  }
  for (const name of names) {
    const file = path.join(dir, name)
    let e: HandinEntry | null = null
    try {
      e = readEntry(JSON.parse(fs.readFileSync(file, 'utf8')))
    } catch {
      e = null
    }
    if (e === null || fileName(e.step) !== name) continue
    if (e.over !== null && now() - Date.parse(e.over.at) > HANDIN_KEEP_MS) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // removed next time
      }
      continue
    }
    entries.set(e.step, e)
  }
  const write = async (e: HandinEntry): Promise<void> => {
    await fs.promises.mkdir(dir, { recursive: true })
    await writeFileAtomic(path.join(dir, fileName(e.step)), `${JSON.stringify(e)}\n`)
  }
  return {
    get: (step) => {
      const e = entries.get(step)
      return e ? structuredClone(e) : null
    },
    pending: () => [...entries.values()].filter((e) => e.over === null).sort((a, b) => a.at.localeCompare(b.at)).map((e) => structuredClone(e)),
    // A new hand-in is known only once it is on disk (its call is answered "recorded" only then). A change to one already
    // kept (its tries) is kept here even when its write fails, so the next write carries it (9 Dec 2026: a busy PC's virus
    // scanner held the file through the rename's retries, the tries count stayed 0 here, and over() then wrote 0 to disk).
    async put(entry) {
      const e = structuredClone(entry)
      if (entries.has(e.step)) entries.set(e.step, e)
      await write(e)
      entries.set(e.step, e)
    },
    async over(step, answer) {
      const was = entries.get(step)
      if (!was) return
      const e: HandinEntry = { ...structuredClone(was), over: { at: new Date(now()).toISOString(), answer: { ok: answer.ok, ...(answer.code ? { code: answer.code } : {}), words: answer.words } } }
      entries.set(step, e)
      await write(e)
    },
    async drop(step) {
      entries.delete(step)
      await fs.promises.rm(path.join(dir, fileName(step)), { force: true })
    }
  }
}

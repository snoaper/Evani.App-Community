// Evani.commons: the record of the automatic Submits of finished columns (3 Dec 2026, Evani.Dev columns 174, 177, 180).
//
// The owner's rule (see REPO-09, his cards of 2026-11-07 and 2026-11-21): a round that passes is sent with no
// click, with the limits that rule sets. Columns 174, 177 and 180 finished with their rounds' makers unread (their authors' work was carried on after
// the usage limit); Evani.App read them again when the desk opened (commons/index.ts reattestAfterOpen), found the rounds
// trusted and better, and then left them "Ready to submit" for the owner's click: the machine's onAttested sends nothing
// from a re-check, because the bar it judged against is the run's start's, not what is live now. That reason stands: a
// round is never sent on old numbers. So the send is not made from the re-check; the same Submit run the owner's click
// starts is started by Evani.App itself (commons/index.ts autoSubmitSweep), which checks Evani.app again first, judges the
// round against what is live then, runs every trust and Share check, and folds, packs and sends it only if it still passes.
//
// This file is what keeps that to once: each round is taken here before its Submit starts, and the record is on disk, so a
// restart, a second re-check or another sweep never starts it again, whatever that Submit found (not better now, refused, sent).
// Taken first and written first: when the record can't be written nothing starts (never twice beats never once; the
// Blocked section's Submit stays the owner's rescue). Pure apart from its one small file.
import fs from 'node:fs'
import path from 'node:path'
import { isRoundId } from '../../../platform/protocol/commonsRecords.ts'

// Between two automatic Submits of the same asset and style (block id), as the old automatic send (commonsCore.ts
// AUTO_SHARE_GAP_MS), so a failing block never storms.
export const AUTO_SUBMIT_GAP_MS = 10 * 60_000
// In all, an hour: today's few finished rounds go at once; a runaway can't.
export const AUTO_SUBMIT_PER_HOUR = 12
const HOUR_MS = 60 * 60_000

export interface AutoSubmitTaken {
  at: number
  block: string
  column: string
}
export type AutoSubmitAnswer = { ok: true } | { done: AutoSubmitTaken } | { wait: number; why: string }
export interface AutoSubmits {
  // Whether this round was taken already (its Submit started, or was about to).
  taken(round: string): AutoSubmitTaken | null
  // Take a round for its automatic Submit now, or say why not: taken already (`done`), or not yet (`wait`, in ms).
  take(round: string, block: string, column: string): AutoSubmitAnswer
  // The Submit was refused before anything started (the machine ignored it): the round may be taken again later.
  release(round: string): void
}
interface State {
  rounds: Record<string, AutoSubmitTaken>
  recent: number[]
}

export function readAutoSubmits(raw: unknown): State {
  const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rounds: State['rounds'] = {}
  const r = o.rounds !== null && typeof o.rounds === 'object' ? (o.rounds as Record<string, unknown>) : {}
  for (const [k, v] of Object.entries(r)) {
    if (!isRoundId(k) || v === null || typeof v !== 'object') continue
    const x = v as Record<string, unknown>
    if (Number.isFinite(x.at) && typeof x.block === 'string' && typeof x.column === 'string') rounds[k] = { at: x.at as number, block: x.block.slice(0, 200), column: x.column.slice(0, 200) }
  }
  const recent = Array.isArray(o.recent) ? (o.recent as unknown[]).filter((t): t is number => Number.isFinite(t)).slice(-500) : []
  return { rounds, recent }
}

export function openAutoSubmits(o: { file: string | null; now: () => number; perHour?: number; gapMs?: number }): AutoSubmits {
  const perHour = o.perHour ?? AUTO_SUBMIT_PER_HOUR
  const gapMs = o.gapMs ?? AUTO_SUBMIT_GAP_MS
  let st: State = { rounds: {}, recent: [] }
  // A file that is there but can't be read might hold any round: nothing is taken on a guess (never read as empty).
  let unreadable = false
  if (o.file !== null && fs.existsSync(o.file)) {
    try {
      st = readAutoSubmits(JSON.parse(fs.readFileSync(o.file, 'utf8')))
    } catch {
      unreadable = true
    }
  }
  function save(next: State): boolean {
    if (o.file === null) {
      st = next
      return true
    }
    try {
      fs.mkdirSync(path.dirname(o.file), { recursive: true })
      const tmp = `${o.file}.part-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...next }, null, 1))
      fs.renameSync(tmp, o.file)
      st = next
      return true
    } catch {
      return false
    }
  }
  return {
    taken: (round) => (st.rounds[round] ? { ...st.rounds[round] } : null),
    take(round, block, column) {
      if (!isRoundId(round)) return { wait: HOUR_MS, why: 'that is not a round id' }
      const was = st.rounds[round]
      if (was) return { done: { ...was } }
      if (unreadable) return { wait: HOUR_MS, why: 'the record of automatic sends can’t be read, so nothing is sent by itself until it can' }
      const t = o.now()
      const last = Math.max(-Infinity, ...Object.values(st.rounds).filter((x) => x.block === block).map((x) => x.at))
      if (t - last < gapMs) return { wait: gapMs - (t - last), why: `a round of ${block} went by itself less than ${Math.round(gapMs / 60_000)} minutes ago` }
      const hour = st.recent.filter((x) => t - x < HOUR_MS)
      if (hour.length >= perHour) return { wait: Math.max(1000, HOUR_MS - (t - Math.min(...hour))), why: `${perHour} rounds went by themselves in the last hour, the most an hour takes` }
      const next: State = { rounds: { ...st.rounds, [round]: { at: t, block, column } }, recent: [...hour, t] }
      if (!save(next)) return { wait: gapMs, why: 'the record of automatic sends could not be written, so nothing is sent by itself yet' }
      return { ok: true }
    },
    release(round) {
      if (!st.rounds[round]) return
      const rounds = { ...st.rounds }
      const at = rounds[round].at
      delete rounds[round]
      const i = st.recent.lastIndexOf(at)
      save({ rounds, recent: i === -1 ? st.recent : [...st.recent.slice(0, i), ...st.recent.slice(i + 1)] })
    }
  }
}

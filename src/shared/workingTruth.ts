// "Working" means real work is going on (the owner's rule: see OWN-09). One rule, read by the Threads tab (its section grouping and its
// header counts, ThreadsPanel.tsx), list_threads / get_thread (threadOverview.ts) and the row grouping (promptGroups.ts):
//
//   - A thread is Working only while it has a live worker: its run hasn't ended, or a handover / pick-up of it is under way
//     (a fresh worker is starting for the same task). A finished helper is never Working because its row is still open
//     (a custom tab's parent row, another job of its request still running): it shows its own place (Queued for its tab,
//     Ready for review, Resolved …).
//   - A custom tab's helper idle between rounds (tabHelper.ts tabWaiting) is queued for its tab, not working.
//   - An older Evani.commons pack (auto-send) round of the same item and style is superseded once a newer round's packer
//     exists: it reads "superseded by rN" and settles as done (nothing is deleted; it stays in the list and in Archived).
//
// Pure: no Node, no Electron (tests/workingTruth.test.mjs).

import type { AgentRun } from './types'
import { handingOver } from './workerSwitch'
import { stillGoing } from './workerEnd'

type LiveRun = Pick<AgentRun, 'endedAt' | 'switchTo' | 'end' | 'handedOver' | 'finishedElsewhere'> & Partial<Pick<AgentRun, 'continues'>>

// A live worker is behind this thread right now (or a handover or pick-up of it is under way).
export const liveWork = (run: LiveRun, now: number): boolean => !run.endedAt || handingOver(run as AgentRun, now) || stillGoing(run as AgentRun)

// The Threads tab header's counts and list_threads status=working, from one place: the heads that have a live worker and
// don't only wait for other work (those sit under Waiting), split into active and paused.
export function workingCounts<R extends LiveRun>(heads: readonly R[], o: { now: number; paused: (r: R) => boolean; awaiting: (r: R) => boolean }): { active: number; paused: number; runs: R[] } {
  const runs = heads.filter((r) => liveWork(r, o.now) && !o.awaiting(r))
  const paused = runs.filter(o.paused).length
  return { active: runs.length - paused, paused, runs }
}

// ---- Superseded pack rounds (Evani.commons auto-send) ----

// "Evani.commons: pack #12 Rivers · Photoreal round 5 (auto-send, try 2)" (resources/builtin-tabs/evani-commons), with or
// without a role in front ("Worker: Evani.commons: pack …", tabParent.ts childTitle).
const PACK_RE = /(?:^|:\s*)Evani\.commons:\s*pack\s+#(\S+)\s+(.*?)\s+·\s+(.*?)\s+round\s+(\d+)\b/i

export interface PackRound { key: string; round: number }
export function packRound(title: string | undefined): PackRound | null {
  const m = PACK_RE.exec(String(title ?? '').replace(/\s+/g, ' ').trim())
  if (!m) return null
  const round = Number(m[4])
  if (!Number.isFinite(round)) return null
  return { key: [m[1], m[2], m[3]].map((s) => s.trim().toLowerCase()).join('\u0000'), round }
}

export const supersededWords = (round: number): string => `superseded by r${round}`

type PackRun = Pick<AgentRun, 'id' | 'task' | 'startedAt'> & LiveRun

// Each older pack round that a newer round's packer (of the same item and style) has superseded: its id → "superseded by
// rN" (N: the newest round there is). A later try of the same round supersedes an earlier try. A round still running is
// real work and is left alone (it isn't superseded until it has ended).
export function supersededPackers(runs: readonly PackRun[], now: number): Map<string, string> {
  const newest = new Map<string, { round: number; startedAt: number; id: string }>()
  const packs: { run: PackRun; p: PackRound }[] = []
  for (const run of runs) {
    const p = packRound(run.task)
    if (!p) continue
    packs.push({ run, p })
    const n = newest.get(p.key)
    if (!n || p.round > n.round || (p.round === n.round && (run.startedAt ?? 0) > n.startedAt)) newest.set(p.key, { round: p.round, startedAt: run.startedAt ?? 0, id: run.id })
  }
  const out = new Map<string, string>()
  for (const { run, p } of packs) {
    const n = newest.get(p.key)!
    if (n.id === run.id || liveWork(run, now)) continue
    out.set(run.id, supersededWords(n.round))
  }
  return out
}

// ---- What a live helper waits for (it isn't stuck) ----

// Plain words for the background run a helper waits for, from its command or description: "its test run", "its build" …
export function backgroundWaitWords(command: string | undefined, description?: string): string {
  const c = `${command ?? ''} ${description ?? ''}`
  if (/\b(?:type ?check|tsc)\b/i.test(c)) return 'its type-check'
  if (/\btest(?::quick)?\b|\btests\b|--test\b|vitest|jest|pytest|playwright|viewport/i.test(c)) return 'its test run'
  if (/\b(?:build|package|cargo|compile|bundle)\b/i.test(c)) return 'its build'
  if (/\b(?:render|export|encode)\b/i.test(c)) return 'its render'
  if (/\b(?:install|npm ci)\b/i.test(c)) return 'its install'
  return 'its background run'
}

// "Waiting for a computer slot · #2 in line" (the chip, the row's detail, list_threads).
export const computerSlotWords = (position: number | undefined): string =>
  `Waiting for a computer slot${position && position > 0 ? ` · #${position} in line` : ''}`

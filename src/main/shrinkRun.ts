// Shrinking long sessions during a pause (see src/shared/shrink.ts for why),
// for Restart & update, Pause all and quit (pause.ts) and the usage pause
// (usagePause.ts). Two parts, at two moments:
//
//   Notes        From the moment the gate closes. Each long worker's next step
//                is refused with the handoff note request (toolGate.ts), so
//                it ends its turn with the note, while its cache is warm. The
//                note is its final reply, caught from its SubagentStop hook.
//                The safe point waits for these (90 seconds each at most), so
//                a worker isn't stopped half-way through writing one. Asking
//                afterwards doesn't work: Claude Code won't resume a worker
//                that Evani.App stopped ("stopped by the user", even after a
//                restart). For the same reason it also waits for the other
//                running workers to end their turn (their next step is
//                refused, so they soon do), instead of stopping them mid-turn.
//   Compactions  Once everything has stopped, just before Evani.App saves the
//                plan and quits (or, for a usage pause, stays paused): each long
//                orchestrator compacts (/compact with a focus), all at once,
//                four minutes at most.
//
// Anything that fails or runs out of time is left as it was and resumes the
// old way. "Skip the notes" stops waiting straight away (a compaction under
// way is stopped, so its conversation stays as it was).
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// (tests/pause.test.mjs). pauseControl.ts and usagePauseControl.ts wire it up.

import { looksLikeNote, type ShrinkCandidate } from '../shared/shrink'
import { redactSecrets } from './secretRedact'

export const NOTE_TIMEOUT_MS = 90_000
// A worker still in the middle of a step when its time is up gets this long
// after the step to write its note.
export const NOTE_AFTER_STEP_MS = 30_000
export const COMPACT_TIMEOUT_MS = 240_000

// ---- Notes ----

export interface NoteCollector {
  // From now on: these long workers are asked for a note (the gate refuses
  // their next step with the request), and the safe point also waits for
  // `others` (the rest of the running workers) to end their turn: a worker
  // stopped mid-turn can't be resumed afterwards ("stopped by the user").
  start(asked: ShrinkCandidate[], others?: string[]): void
  // A worker ended its turn (SubagentStop): its final reply.
  onStop(agentId: string, text: string | null | undefined): void
  // Workers that haven't ended their turn yet, before their deadline (the safe point waits for these).
  writing(): string[]
  // Whether a worker is one asked for a note and still writing it (for the gate).
  asked(agentId: string): boolean
  // "Skip the notes", or the pause was forced: stop waiting for the rest.
  skip(): void
  notes(): Record<string, string> // by agent id
  failed(): string[] // asked but no note: they resume the old way
  progress(): { done: number; total: number } // notes written, of those asked
  reset(): void
}

// `stepping(agentId)`: whether that worker is in the middle of a step (a
// build, say); its time doesn't run out until shortly after the step ends.
export function createNoteCollector(o: { now(): number; timeoutMs?: number; stepping?(agentId: string): boolean; onChange?(): void }): NoteCollector {
  const timeoutMs = o.timeoutMs ?? NOTE_TIMEOUT_MS
  // late: its time ran out, but a note that still comes before the pause
  // moves on counts (skip() and the pause moving on make it final).
  type Entry = { state: 'writing' | 'done' | 'failed'; until: number; ask: boolean; note?: string; late?: boolean }
  const entries = new Map<string, Entry>()
  const changed = () => o.onChange?.()
  const expire = () => {
    const now = o.now()
    for (const [id, e] of entries) {
      if (e.state !== 'writing' || now < e.until) continue
      if (o.stepping?.(id)) e.until = now + NOTE_AFTER_STEP_MS
      else {
        e.state = 'failed'
        e.late = true
      }
    }
  }
  const askedOnes = () => [...entries].filter(([, e]) => e.ask)
  return {
    start(asked, others = []) {
      const until = o.now() + timeoutMs
      for (const w of asked) entries.set(w.id, { state: 'writing', until, ask: true })
      for (const id of others) if (!entries.has(id)) entries.set(id, { state: 'writing', until, ask: false })
      changed()
    },
    onStop(agentId, text) {
      const e = entries.get(agentId)
      if (!e || !(e.state === 'writing' || (e.late && e.state === 'failed'))) return
      e.late = false
      if (!e.ask) e.state = 'done'
      else if (looksLikeNote(text)) {
        e.state = 'done'
        e.note = redactSecrets(String(text).trim()) // kept in the resume plan: key-vault secrets masked
      } else e.state = 'failed'
      changed()
    },
    writing() {
      expire()
      return [...entries].filter(([, e]) => e.state === 'writing').map(([id]) => id)
    },
    asked: (agentId) => {
      const e = entries.get(agentId)
      return !!e?.ask && e.state === 'writing'
    },
    skip() {
      for (const e of entries.values()) {
        if (e.state === 'writing') e.state = 'failed'
        e.late = false
      }
      changed()
    },
    notes: () => Object.fromEntries(askedOnes().filter(([, e]) => e.state === 'done').map(([id, e]) => [id, e.note!])),
    failed() {
      expire()
      return askedOnes()
        .filter(([, e]) => e.state === 'failed')
        .map(([id]) => id)
    },
    progress: () => ({ done: askedOnes().filter(([, e]) => e.state === 'done').length, total: askedOnes().length }),
    reset() {
      entries.clear()
      changed()
    }
  }
}

// ---- Compactions ----

export interface CompactDeps {
  // Compact a project's orchestrator: resolves once done, with the sizes
  // before and after (null if it failed).
  compact(projectId: string): Promise<{ pre: number; post?: number } | null>
  // Stop a compaction that ran out of time or was skipped.
  stopCompact?(projectId: string): Promise<void> | void
  later(ms: number, fn: () => void): () => void // returns a function that cancels it
  timeoutMs?: number
  onProgress?(done: number, total: number): void
}

export interface CompactResult {
  compacted: Record<string, { pre: number; post?: number }> // by project id
  failed: string[] // project ids left as they were
  skipped: boolean
}

export interface CompactRun {
  done: Promise<CompactResult>
  skip(): void
}

export function runCompactions(orchestrators: ShrinkCandidate[], d: CompactDeps): CompactRun {
  const result: CompactResult = { compacted: {}, failed: [], skipped: false }
  const settled = new Set<string>()
  const running = new Set<string>()
  const cancels: (() => void)[] = []
  let over = false
  const ids = [...new Set(orchestrators.map((o) => o.projectId))]

  const one = (projectId: string) =>
    new Promise<void>((resolve) => {
      running.add(projectId)
      const end = async (sizes: { pre: number; post?: number } | null, timedOut: boolean) => {
        if (!running.delete(projectId) || over) return resolve()
        settled.add(projectId)
        if (sizes) {
          result.compacted[projectId] = sizes
          d.onProgress?.(Object.keys(result.compacted).length, ids.length)
        } else {
          result.failed.push(projectId)
          if (timedOut) await Promise.resolve(d.stopCompact?.(projectId)).catch(() => {})
        }
        resolve()
      }
      cancels.push(d.later(d.timeoutMs ?? COMPACT_TIMEOUT_MS, () => void end(null, true)))
      d.compact(projectId).then(
        (sizes) => end(sizes, false),
        () => end(null, false)
      )
    })

  let skipNow: () => void = () => {}
  const skipped = new Promise<void>((resolve) => (skipNow = resolve))
  d.onProgress?.(0, ids.length)
  const done = Promise.race([Promise.all(ids.map(one)).then(() => false), skipped.then(() => true)]).then(async (wasSkipped) => {
    over = true
    result.skipped = wasSkipped
    for (const cancel of cancels) cancel()
    for (const projectId of running) await Promise.resolve(d.stopCompact?.(projectId)).catch(() => {})
    running.clear()
    for (const id of ids) if (!settled.has(id)) result.failed.push(id)
    return result
  })
  return { done, skip: () => skipNow() }
}

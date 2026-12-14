// Shrinking long sessions before Evani.App pauses, so they restart cheaply.
//
// Why: a prompt cache entry lives 5 minutes (workers) or an hour
// (orchestrators) after its last use, and a conversation picked up in a new
// Claude Code process starts a new cache anyway (its system prompt changes:
// the date, git status). So after Restart & update, Pause all and quit, or a
// long pause, every resumed session re-sends its whole context at the
// cache-write price (1.25x or 2x input, against about 0.1x for a cache read).
// A few long sessions make that millions of tokens in a couple of minutes.
//
// So while their caches are still warm (cheap to read):
//   workers       over the threshold write a short handoff note (goal, done,
//                 left, key files and decisions, next step) as they stop:
//                 when the pause refuses their next step, the refusal asks
//                 for the note (toolGate.ts), and it's their final reply.
//                 Afterwards a fresh worker starts from the note instead of
//                 the old one being resumed with its whole context. (Asking
//                 later doesn't work: Claude Code won't resume a worker that
//                 was stopped, so it must be asked before it stops.)
//   orchestrators over the threshold compact (/compact with a focus) once
//                 everything has stopped, just before Evani.App quits.
// If a note or a compaction fails or times out, that session resumes as before.
//
// This file: the settings, the texts, which sessions to shrink and the
// estimates (tokens, API-price cost, share of a plan limit). Shared by the
// main process (pauseControl.ts, usagePause.ts) and the window (the dialogs,
// Settings). Its imports (usageCost.ts, handoffNote.ts) have none, so tests
// and scripts/shrink-live-check.mjs load it directly.

import { costOf } from './usageCost'
import { NOTE_IS_DATA, handoffNoteRequest, noteBlock } from './handoffNote'

// ---- Settings ----

export const DEFAULT_SHRINK_THRESHOLD = 150_000
export const MIN_SHRINK_THRESHOLD = 20_000
export const MAX_SHRINK_THRESHOLD = 900_000
export const DEFAULT_AUTO_PAUSE_PERCENT = 98
export const MIN_AUTO_PAUSE_PERCENT = 80
export const MAX_AUTO_PAUSE_PERCENT = 99

export interface ShrinkSettings {
  enabled: boolean // "Before restarting, save short notes so work restarts cheaply" (default on)
  threshold: number // only sessions with more than this many tokens in context
}

export interface AutoPauseSettings {
  enabled: boolean // "Automatically pause and tidy up at 98% of session or week" (default on)
  percent: number // 80-99
}

interface ShrinkSettingFields {
  shrinkBeforePause?: boolean
  shrinkThreshold?: number
  autoPauseUsage?: boolean
  autoPausePercent?: number
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

export function shrinkSettingsOf(s: ShrinkSettingFields | null | undefined): ShrinkSettings {
  const t = Number(s?.shrinkThreshold)
  return {
    enabled: s?.shrinkBeforePause !== false,
    threshold: Number.isFinite(t) && t > 0 ? clamp(Math.round(t), MIN_SHRINK_THRESHOLD, MAX_SHRINK_THRESHOLD) : DEFAULT_SHRINK_THRESHOLD
  }
}

export function autoPauseOf(s: ShrinkSettingFields | null | undefined): AutoPauseSettings {
  const p = Number(s?.autoPausePercent)
  return {
    enabled: s?.autoPauseUsage !== false,
    percent: Number.isFinite(p) && p > 0 ? clamp(Math.round(p), MIN_AUTO_PAUSE_PERCENT, MAX_AUTO_PAUSE_PERCENT) : DEFAULT_AUTO_PAUSE_PERCENT
  }
}

// ---- The texts ----

// The note's format, the compaction focus and the note's shape are shared by
// every shrinker (handoffNote.ts); re-exported here for the scripts that load this file.
export { COMPACT_FOCUS, MIN_NOTE_CHARS, looksLikeHandoffNote as looksLikeNote } from './handoffNote'

// What a long worker's next step is refused with while Evani.App pauses
// (toolGate.ts): write the handoff note as your final reply.
export const NOTE_REQUEST = handoffNoteRequest({
  who: 'worker',
  situation:
    'Evani.App is pausing all work (to restart, to close, or because the plan usage limit is nearly used up), so this step was not run. ' +
    "Don't retry it and don't use any more tools. A fresh worker will carry on later from a short handoff note, so that it doesn't have " +
    'to reload everything you have read.'
})

const FRESH_LINE: Record<string, string> = {
  update: 'Continue from here; the previous worker was paused by an Evani.App restart.',
  shutdown: 'Continue from here; the previous worker was paused by an Evani.App restart.',
  usage: 'Continue from here; the previous worker was paused while the plan usage limit reset.'
}

// A fresh worker's brief: the note word for word (as data), then where it came from.
export function freshWorkerBrief(note: string, source: string = 'update'): string {
  return `${noteBlock(note)}\n\n${NOTE_IS_DATA}\n\n${FRESH_LINE[source] ?? FRESH_LINE.update}`
}

// ---- Which sessions ----

export interface ShrinkCandidate {
  kind: 'worker' | 'orchestrator'
  projectId: string
  id: string // the worker's agent id, or the project id for its orchestrator
  title: string // the thread's task, or the project's name
  worker?: string // e.g. "opus-high"
  tokens: number // in its context now
  model: string
  warm: boolean // its prompt cache is still live
  ttl1h: boolean // its cache entries are 1-hour ones (else 5-minute)
}

// Over the threshold and still warm (a cold one would cost a full reload just
// to write the note or compact, which saves nothing), biggest first.
export function pickShrinkTargets(candidates: ShrinkCandidate[], threshold: number): ShrinkCandidate[] {
  return candidates.filter((c) => c.tokens > threshold && c.warm).sort((a, b) => b.tokens - a.tokens)
}

// ---- Estimates ----

// Sizes after shrinking (measured with scripts/shrink-live-check.mjs and
// real compactions): a note is up to ~2.5k tokens; a fresh worker's system
// prompt and tools come to ~15k; a compacted orchestrator is its system
// prompt, tools and summary, ~45k.
export const NOTE_TOKENS = 2_500
export const FRESH_WORKER_TOKENS = 15_000
export const COMPACTED_TOKENS = 45_000
export const COMPACT_OUTPUT_TOKENS = 12_000

// Share of a plan limit per $1 of API-price usage, used until agentUsage.ts
// has calibrated the real one: 4.3M tokens of cache writes (about $25) took
// 8% of a 5-hour session; a week is roughly ten sessions.
export const FALLBACK_PER_DOLLAR = { session: 0.32, week: 0.032 }

const counts = (c: Partial<{ input: number; output: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number }>) => ({
  input: 0,
  output: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  ...c
})

// Re-sending `tokens` as a fresh cache write (what a resume costs).
export function reloadCost(c: Pick<ShrinkCandidate, 'model' | 'ttl1h'>, tokens: number): number {
  return costOf(c.model, counts(c.ttl1h ? { cacheWrite1h: tokens } : { cacheWrite5m: tokens }))
}

// Reading its context once more (warm: a cache read; cold: a write).
function readCost(c: ShrinkCandidate): number {
  return c.warm ? costOf(c.model, counts({ cacheRead: c.tokens })) : reloadCost(c, c.tokens)
}

// What shrinking it costs now: reading its context and writing the note or summary.
export function shrinkCost(c: ShrinkCandidate): number {
  return readCost(c) + costOf(c.model, counts({ output: c.kind === 'worker' ? NOTE_TOKENS : COMPACT_OUTPUT_TOKENS }))
}

// How big it is when picked up again, after shrinking.
export function tokensAfter(c: ShrinkCandidate): number {
  return c.kind === 'worker' ? Math.min(c.tokens, FRESH_WORKER_TOKENS + NOTE_TOKENS) : Math.min(c.tokens, COMPACTED_TOKENS)
}

export interface ShrinkEstimate {
  notes: number // workers that write a note
  compacts: number // orchestrators that compact
  beforeTokens: number // reloaded on resume without shrinking
  afterTokens: number // reloaded on resume after shrinking
  savedTokens: number
  costNow: number // $ the shrinking itself costs (API prices)
  savedCost: number // $ saved overall: reloading avoided, minus costNow
}

export function estimateShrink(targets: ShrinkCandidate[]): ShrinkEstimate {
  let before = 0
  let after = 0
  let beforeCost = 0
  let afterCost = 0
  let costNow = 0
  for (const t of targets) {
    before += t.tokens
    after += tokensAfter(t)
    beforeCost += reloadCost(t, t.tokens)
    afterCost += reloadCost(t, tokensAfter(t))
    costNow += shrinkCost(t)
  }
  return {
    notes: targets.filter((t) => t.kind === 'worker').length,
    compacts: targets.filter((t) => t.kind === 'orchestrator').length,
    beforeTokens: before,
    afterTokens: after,
    savedTokens: Math.max(0, before - after),
    costNow,
    savedCost: Math.max(0, beforeCost - afterCost - costNow)
  }
}

// When the plan limit is nearly used up (usagePause.ts): keep the shrinking
// within `budget` ($ at API prices). Compactions go first, biggest first
// (they read the longest contexts and write a long summary), then notes,
// biggest first. Returns what's kept and what's dropped (those resume as before).
export function fitToBudget(targets: ShrinkCandidate[], budget: number): { kept: ShrinkCandidate[]; dropped: ShrinkCandidate[] } {
  const kept = [...targets].sort((a, b) => b.tokens - a.tokens)
  const dropped: ShrinkCandidate[] = []
  const cost = () => estimateShrink(kept).costNow
  while (kept.length && cost() > budget) {
    const i = kept.findIndex((t) => t.kind === 'orchestrator')
    dropped.push(kept.splice(i >= 0 ? i : 0, 1)[0])
  }
  return { kept, dropped }
}

// ---- What the window shows ----

// One limit's share of `cost`, in percent (null: unknown).
export const percentOfLimit = (cost: number, perDollar: number | null | undefined): number | null =>
  perDollar && perDollar > 0 ? cost * perDollar : null

export function tokensLabel(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(Math.round(n))
}

const percentLabel = (p: number) => (p >= 10 ? `${Math.round(p)}%` : p >= 1 ? `${Math.round(p)}%` : p >= 0.1 ? `${p.toFixed(1)}%` : 'under 0.1%')

// "~3.1M tokens of reloading, about 6% of your session"
export function savingText(tokens: number, percent: number | null, limit: 'session' | 'week' = 'session'): string {
  const share = percent !== null && percent > 0 ? `, about ${percentLabel(percent)} of your ${limit}` : ''
  return `~${tokensLabel(tokens)} tokens of reloading${share}`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The pause dialog while it runs: "Saving short notes for 6 agents so they restart cheaply…"
export interface ShrinkProgress {
  notes: { done: number; total: number }
  compacts: { done: number; total: number }
}

export function shrinkStep(p: ShrinkProgress): string {
  const { notes, compacts } = p
  const parts: string[] = []
  if (notes.total) parts.push(notes.done ? `${notes.done} of ${plural(notes.total, 'note')} saved` : '')
  if (compacts.total) parts.push(compacts.done ? `${compacts.done} of ${plural(compacts.total, 'conversation')} compacted` : '')
  const done = parts.filter(Boolean)
  const head =
    notes.total && compacts.total
      ? `Saving short notes for ${plural(notes.total, 'agent')} and compacting ${plural(compacts.total, 'long conversation')} so they restart cheaply…`
      : notes.total
        ? `Saving short notes for ${plural(notes.total, 'agent')} so they restart cheaply…`
        : `Compacting ${plural(compacts.total, 'long conversation')} so ${compacts.total === 1 ? 'it restarts' : 'they restart'} cheaply…`
  return done.length ? `${head} (${done.join(', ')})` : head
}

// Saved in the resume plan (and the update log): what the shrinking did.
export interface ShrinkSummary {
  notes: number // notes written
  compacts: number // orchestrators compacted
  failed: number // asked but no note or compaction in time (resume as before)
  skipped?: boolean // "Skip the notes"
  beforeTokens: number
  afterTokens: number
  savedTokens: number
  costNow: number
  savedCost: number
  savedPercent?: number // of the 5-hour session (or the week, for a week pause)
  limit?: 'session' | 'week'
}

// "Saved ~3.1M tokens of reloading, about 6% of your session."
export function summaryText(s: ShrinkSummary): string {
  if (!s.savedTokens) return ''
  return `Saved ${savingText(s.savedTokens, s.savedPercent ?? null, s.limit ?? 'session')}.`
}

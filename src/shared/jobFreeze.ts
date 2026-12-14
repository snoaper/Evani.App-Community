// Pausing jobs to bring the PC's load down (src/main/jobFreezeCore.ts, jobFreeze.ts):
// the computer-use card's "Yes please, pause to reduce load and restart later" hands the
// choice to the orchestrator of each project causing the load. It gets the load census
// and calls pause_jobs: those processes (and what they started) are frozen, keep their
// progress, and carry on by themselves when the time is up (or on Resume now in the PC
// button's list, or resume_jobs). Plain data and small helpers, shared with the window.

import { PAUSE_TOOL_NAME, PAUSE_TOOL_FULL_NAME } from './bible/names' // words: the Evani Bible
export { PAUSE_TOOL_NAME, PAUSE_TOOL_FULL_NAME }
export const RESUME_TOOL_NAME = 'resume_jobs'
export const RESUME_TOOL_FULL_NAME = `mcp__vibedeck__${RESUME_TOOL_NAME}`
export const FREEZE_TOOL_FULL_NAMES = [PAUSE_TOOL_FULL_NAME, RESUME_TOOL_FULL_NAME]

export const MIN_PAUSE_MINUTES = 1
export const MAX_PAUSE_MINUTES = 120
export const DEFAULT_PAUSE_MINUTES = 15

// Whole minutes from 1 to 120; anything missing or invalid is 15.
export function clampPauseMinutes(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_PAUSE_MINUTES
  return Math.min(MAX_PAUSE_MINUTES, Math.max(MIN_PAUSE_MINUTES, Math.round(n)))
}

// The card's first button, and what the card says once it is clicked.
export const RESOURCE_PAUSE_OPTION = 'Yes please, pause to reduce load and restart later'
export const RESOURCE_PAUSING_LINE = 'Your orchestrator is pausing jobs to bring the load down.'

// The orchestrator's prompt line (orchestrator.ts), next to the resource_check rule.
import { PAUSE_JOBS_PROMPT_NOTE } from './bible/orchestration' // words: the Evani Bible
export { PAUSE_JOBS_PROMPT_NOTE }

// A paused job, as the PC button's list shows it.
export interface PausedJobView {
  id: string // its root process: "<pid>:<start time>"
  projectId: string
  projectName?: string
  label: string // "node run-shard.mjs"
  worker?: string // the thread that started it, when Evani.App can tell
  processes: number
  pausedAt: number
  until: number // ms since 1970: it carries on by itself then
  reason: string
  state: 'paused' | 'resuming'
}

// "resumes in 12 min" / "resumes in under a minute".
export function resumesInWords(until: number, now: number): string {
  const ms = until - now
  if (ms <= 60_000) return 'resumes in under a minute'
  const min = Math.ceil(ms / 60_000)
  if (min < 90) return `resumes in ${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return `resumes in ${h} h${m ? ` ${m} min` : ''}`
}

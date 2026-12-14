// When a helper may run on Gemini (Google's Antigravity CLI, on the person's own Google sign-in): pure
// rules, shared by the worker start (src/main/geminiWorker.ts) and the Settings row (GoogleSetup.tsx),
// tested in tests/googleAgyWorker.test.mjs. The owner's picks (10 Dec 2026), SAFE-53:
//   - only when the person picks it: a project's helpers run on Gemini only after the person switched
//     "Helpers in this project use Gemini" on; never as an automatic fail-over when Claude or ChatGPT
//     run out, never because an orchestrator asked for it;
//   - one Gemini helper at a time per Google sign-in (this computer's agy has one);
//   - no scheduled or unattended runs until Google confirms them in writing.

import type { AgyPhase } from './googleAgy'

// A project's own switch (Project.geminiWorkers): set only by the person, in Settings.
export interface ProjectGemini {
  on: boolean
  model?: string // a model from `agy models`; none: agy's own default
  since: number
}

export const GEMINI_RUN_WORDS = 'Gemini (your Google account)'

// Shown wherever a Gemini choice would appear for scheduled or unattended work, and in the refusal.
export const GEMINI_UNATTENDED_WHY =
  'Gemini helpers run only while you are using Evani.App yourself: Google hasn’t confirmed in writing that its personal plans allow scheduled or unattended runs, so scheduled work and CEO mode stay on Claude or ChatGPT.'

export const GEMINI_ONE_AT_A_TIME = 'Gemini helpers run one at a time on your Google sign-in.'

export interface GeminiStartFacts {
  pickedByPerson: boolean // the project's switch, turned on by the person
  failover?: boolean // asked as a stand-in for another provider that ran out
  scheduled: boolean // a schedule's run is going in the project, or the request is a scheduled message
  unattended: boolean // CEO mode, or another start nobody is there for
  running: number // Gemini helpers running now on this computer's Google sign-in
  phase: AgyPhase | null // the last check of Google's tool
  limitWords?: string // "Limit reached until 14:05"
  // The plan's own extra-credits setting, from that check (AgyUsage.extraCredits): only 'off' may start (review 4 H1).
  extraCredits?: 'on' | 'off'
}

export const GEMINI_CREDITS_ON =
  'Your Google plan is set to use extra AI credits automatically (“Always”), which can cost money without asking, so Evani.App won’t start a Gemini helper. Set Google’s extra AI credits to “Never”, then start it again.'
// The same, as a standing note under the Settings switch (no helper was asked for).
export const GEMINI_CREDITS_ON_NOTE = 'Your Google plan uses extra AI credits automatically (“Always”), which can cost money without asking, so Gemini helpers won’t start. Set Google’s extra AI credits to “Never” to use them.'
export const GEMINI_CREDITS_UNREAD_NOTE = 'Gemini helpers start only once Google’s tool reports that your plan’s extra AI credits are off (“Never”), so nothing can cost money without asking. It hasn’t reported that yet.'
export const GEMINI_CREDITS_UNREAD =
  'Evani.App can’t confirm from Google’s tool that your plan’s extra AI credits are switched off (“Never”), and with them on agy could spend money without asking, so the Gemini helper wasn’t started. Make sure they are set to “Never” in Google’s settings; Evani.App starts Gemini helpers once Google’s tool reports it.'

// Why this start may not run on Gemini (plain words), or null: it may.
export function geminiStartRefusal(f: GeminiStartFacts): string | null {
  if (!f.pickedByPerson) return 'Gemini runs a helper only when you pick it: switch on “Helpers in this project use Gemini” in Settings › Accounts & plan › Google.'
  if (f.failover) return 'Gemini never stands in automatically when Claude or ChatGPT run out; it runs only where you picked it.'
  if (f.scheduled || f.unattended) return GEMINI_UNATTENDED_WHY
  if (f.phase === 'limit') return `Your Google plan’s limit is reached${f.limitWords ? ` (${f.limitWords.replace(/^Limit reached /, '')})` : ''}. Evani.App never buys more; the helper wasn’t started.`
  if (f.phase !== 'ready') return 'Google isn’t ready on this computer (set it up or sign in again in Settings › Accounts & plan › Google), so the helper wasn’t started.'
  if (f.running > 0) return `${GEMINI_ONE_AT_A_TIME} Another one is running now, so this one wasn’t started: start it again when that one has finished.`
  if (f.extraCredits === 'on') return GEMINI_CREDITS_ON
  if (f.extraCredits !== 'off') return GEMINI_CREDITS_UNREAD
  return null
}

// A scheduled message (shared/schedule.ts scheduledMessage starts it with "⏰ Scheduled:"), or the request a schedule's
// helpers are bound to (promptEngineer.ts bindScheduledLinker: `Scheduled run "<name>": …`). The start also checks
// the project's scheduled turn and the caller's own run (geminiWorker.ts): words alone are never the only check.
export const isScheduledText = (text: string | null | undefined): boolean => /^\s*(?:⏰\s*Scheduled:|\[?Scheduled run ")/.test(String(text ?? ''))

// One slot per Google sign-in: taken by a starting helper, given back when it ends.
export class GeminiSlot {
  private holder: string | null = null
  take(runId: string): boolean {
    if (this.holder && this.holder !== runId) return false
    this.holder = runId
    return true
  }
  release(runId: string): void {
    if (this.holder === runId) this.holder = null
  }
  get running(): number {
    return this.holder ? 1 : 0
  }
  get who(): string | null {
    return this.holder
  }
}

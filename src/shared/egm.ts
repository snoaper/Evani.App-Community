// "EGM — Evani Game Builder": a tick on the prompt engineer's card for the guided game-creation pipeline (the Evani
// Bible's TOOL-36, src/shared/bible/tools.ts; the design: docs/egm-design.md). Pure: no Electron, no files.
//
//   - Off unless the customer ticks it: the engineer never ticks it, and an untouched card carries nothing (egmOf).
//   - On, the confirmed brief carries one line (egmLine), and the harness adds the same directive to every worker the
//     job starts (egmLaunchPrompt, src/main/conceptReview.ts), so it does not depend on the orchestrator remembering.
//   - The user's own words (inside <original>) never switch it on: only the line Evani.App wrote (egmFlagged).
//   - The two EGM tools (src/main/egmToolsCore.ts) refuse unless the project's current job is flagged.

import { EGM_DIRECTIVE_HEAD, EGM_LABEL, EGM_WORKFLOW_ID, egmDirective } from './bible/tools' // words: the Evani Bible (TOOL-36)

export { EGM_LABEL, EGM_WORKFLOW_ID }
export const EGM_TOOLTIP =
  'EGM — Evani Game Builder: builds your game step by step. A game spec, three concept pictures of play, one cut-out picture per asset ' +
  '(each kept as its own item in Evani.commons), an optional 3D step that asks you first, then a first playable Evani.dev game on simple blocks ' +
  'that swaps in each finished model while it runs. Uses your signed-in ChatGPT for pictures. Off unless you tick it.'

/** The tick's value: only ever on when the customer ticked it, and only for work. */
export function egmOf(answers: { egm?: boolean } | undefined, intent?: 'work' | 'question' | 'chat'): boolean {
  return answers?.egm === true && (!intent || intent === 'work')
}

/** The confirmed brief's line. Off: nothing at all. */
export const egmLine = (on: boolean): string => (on ? egmDirective() : '')

const outsideOriginal = (requestText: string | null | undefined): string => {
  const text = String(requestText ?? '')
  const start = text.indexOf('<original>\n')
  const end = start >= 0 ? text.indexOf('\n</original>', start) : -1
  return start >= 0 && end >= 0 ? text.slice(0, start) + text.slice(end) : text
}

/** Whether a confirmed request (its full message) has EGM on. The user's own words never switch it on. */
export const egmFlagged = (requestText: string | null | undefined): boolean =>
  outsideOriginal(requestText).split('\n').some((line) => line.startsWith(EGM_DIRECTIVE_HEAD))

export const hasEgmDirective = (prompt: string | null | undefined): boolean => String(prompt ?? '').includes(EGM_DIRECTIVE_HEAD)

/** A worker prompt with the directive added once (the same text back when it is there already). */
export function withEgmDirective(prompt: string): string {
  const p = String(prompt ?? '')
  if (hasEgmDirective(p)) return p
  return `${p.replace(/\s+$/, '')}\n\n${egmDirective()}`
}

/** The harness's step for one worker launch: the directive when the job's confirmed brief has EGM on; never a researcher. */
export function egmLaunchPrompt(prompt: string, jobBrief: string | null | undefined, worker = ''): string {
  if (!egmFlagged(jobBrief) || /^research/i.test(worker)) return prompt
  return withEgmDirective(prompt)
}

/** The refusal an EGM tool gives outside a ticked job. */
export const EGM_OFF_TEXT = `${EGM_LABEL} is off for this job, so nothing was done. It runs only when the customer ticks it on the brief card.`

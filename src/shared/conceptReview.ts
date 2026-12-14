// "Concept review": a tick box on the prompt engineer's card, next to Research first and QQloop.
// Off by default. On, the confirmed brief says "Concept review: on." and carries the directive below,
// and the harness (src/main/conceptReview.ts) also puts the directive into every worker's prompt, so
// it does not depend on the orchestrator remembering. Off: nothing is added anywhere.
// Pure (no Electron, no files).

import { CONCEPT_LABEL } from './bible/names' // words: the Evani Bible
export { CONCEPT_LABEL }
export const CONCEPT_TOOLTIP = 'Show a quick, low-cost concept to confirm before the full build'

// The goal-level directive. HTML is always the first choice (owner's rule, 2026-10-26): one self-contained
// HTML concept page. The fallback is for work where a page cannot show the idea. The same constant is used by
// the confirmed brief, the harness hook (Claude and Codex workers) and the orchestrator's word-for-word rule.
export const CONCEPT_DIRECTIVE =
  'Concept review: before building for real, work out the cheapest way to show a concept that lets the user confirm the direction. ' +
  'HTML is the first choice: make ONE self-contained HTML concept page (a mockup or prototype with inline CSS, JS and SVG, no network, no external files, so it opens offline) ' +
  'and save it as .evani/tmp/concept-<name>/index.html in the project folder. ' +
  'Present it with the html_preview tool, or a Browser-tab link, and say where the file is. ' +
  'Use another format only when HTML is clearly unsuitable (for example a pure backend or data-pipeline change): pick the best alternative, and write one short line in the chat next to the concept saying why HTML did not fit. ' +
  "Use low-usage tools (no heavy builds, renders or large code), and wait for the user's answer before building the final version."

// The rule in the orchestrator's own prompt.
import { CONCEPT_ORCHESTRATOR_RULE } from './bible/stages' // words: the Evani Bible
export { CONCEPT_ORCHESTRATOR_RULE }

// The toggle's value: only ever on when the user ticked it, and only for work.
export function conceptReviewOf(answers: { conceptReview?: boolean } | undefined, intent?: 'work' | 'question' | 'chat'): boolean {
  return answers?.conceptReview === true && (!intent || intent === 'work')
}

// The confirmed brief's lines. Off: nothing at all.
export function conceptLine(on: boolean): string {
  return on ? `${CONCEPT_LABEL}: on. ${CONCEPT_DIRECTIVE}` : ''
}

// A worker prompt with the directive added (once), for the harness. Same text back when it is there already.
export function withConceptDirective(prompt: string): string {
  const p = String(prompt ?? '')
  if (p.includes(CONCEPT_DIRECTIVE)) return p
  return `${p.replace(/\s+$/, '')}\n\n${CONCEPT_DIRECTIVE}`
}

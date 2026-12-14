// "Detailed object building (TMS)": the prompt engineer's automatic tick for the bundled Evani.TMS skill
// (resources/evani-skills/skills/evani-tms), and where that skill builds. The rule is the Evani Bible's
// TOOL-32 (src/shared/bible/tools.ts: the owner's brief of 15 Nov 2026); this file is its plain logic,
// shared by the main process, the brief card and tests/tmsSkill.test.mjs. Pure: no Electron, no files.
//
//   - The engineer's own call (`tms` in its JSON, EngineerResult.tmsSkill): one non-living object, or a
//     game that needs separate non-living objects. Missing on older cards: not selected.
//   - The card's tick starts from that call and is the owner's to flip (EngineerAnswers.tms): his tick or
//     untick always wins, and is what the job carries (tmsSkillOf).
//   - The route (tmsTargetOf): code for Evani.dev unless the user's OWN words name Blender. Never from a
//     file type, a .blend in the project, the engineer's brief or an agent's words.
//   - A selected job's confirmed brief carries one line (tmsLine); the harness adds the same directive to
//     each worker it starts for that job (withTmsDirective), so the worker loads the skill first.

import { TMS_DIRECTIVE_HEAD, TMS_LABEL, TMS_NOT_USED_LINE, TMS_ROUTE_BLENDER, TMS_SHEET_MAKERS, TMS_TICK_ENGINEER, tmsDirective } from './bible/tools' // words: the Evani Bible (TOOL-32, TOOL-33)
import { isTabShown } from './projectTabs'

export { TMS_LABEL, TMS_TICK_ENGINEER }
export const TMS_TOOLTIP =
  'Detailed object building (TMS): the helper builds each object part by part from a reference sheet and checks every stage against it with you. ' +
  'Ticked by itself for a single non-living object, or a game that needs such objects made; untick to skip it, or tick it yourself. ' +
  'Objects are built in code for Evani.dev unless you name Blender.'

// ---- Where it builds ----

export type TmsTarget = 'code' | 'blender'

// "in Blender", "with Blender", "using Blender", "Blender model": the user asks for Blender by name.
const NAMES_BLENDER = /\b(?:in|with|using|use|inside|via|through|into)\s+(?:live\s+|the\s+|my\s+)?blender\b|\bblender\s+(?:model|build|route|pipeline|workflow|version)\b/i
// "not in Blender", "no Blender", "instead of Blender": named only to refuse it.
const REFUSES_BLENDER = /\b(?:not|no|never|without|don'?t|do not|instead of|rather than|avoid|skip)\b[^.?!\n]{0,24}\bblender\b/i
// The user also asks for code by name: code wins (Blender is never the route when the words pull both ways).
const NAMES_CODE = /\b(?:in|as|with|by)\s+code\b|\bcode[- ](?:built|defined|driven|based)\b|\b(?:for|in)\s+evani\s*\.?\s*dev\b/i

/**
 * The route for a TMS build, from the user's own words only (their message, what they typed on the card).
 * 'blender' only when those words ask for Blender by name; everything else is 'code' (Evani.dev).
 */
export function tmsTargetOf(userWords: string | null | undefined): TmsTarget {
  const text = String(userWords ?? '')
  if (!NAMES_BLENDER.test(text)) return 'code'
  if (REFUSES_BLENDER.test(text) || NAMES_CODE.test(text)) return 'code'
  return 'blender'
}

/** The user's own words on a card: the message and what they typed (never the engineer's brief or file names). */
export function tmsUserWords(original: string | undefined, answers?: { extra?: string; answers?: Record<string, { option?: string; text?: string }> }): string {
  const typed = Object.values(answers?.answers ?? {}).map((a) => a?.text ?? '')
  return [original ?? '', answers?.extra ?? '', ...typed].filter((s) => s.trim()).join('\n')
}

// ---- Who makes the reference sheet (TOOL-33) ----

export { TMS_NOT_USED_LINE, TMS_SHEET_MAKERS }
export type TmsSheetMaker = (typeof TMS_SHEET_MAKERS)[number]

/**
 * The maker of a TMS reference sheet: the first in the owner's order (OpenAI, then Google, then Claude) that can make
 * a picture now, or null when none can: then the skill is not used at all. `available` says, per maker, whether it can
 * make a picture now (signed in, switched on, its tool present, not refused, not failed after its normal tries); a
 * maker left out counts as not available. Never a matter of taste.
 */
export function tmsSheetMaker(available: Partial<Record<TmsSheetMaker, boolean>> | null | undefined): TmsSheetMaker | null {
  return TMS_SHEET_MAKERS.find((m) => available?.[m] === true) ?? null
}

/** The makers still to try after some were tried and found not available, in order ([] when none is left: no TMS). */
export function tmsSheetMakersLeft(tried: readonly string[] | null | undefined): TmsSheetMaker[] {
  return TMS_SHEET_MAKERS.filter((m) => !(tried ?? []).includes(m))
}

/** Whether the skill is used at all: only when some maker can make its sheet (a sheet the user gives needs none). */
export const tmsUsedWith = (available: Partial<Record<TmsSheetMaker, boolean>> | null | undefined, userGaveSheet = false): boolean =>
  userGaveSheet || tmsSheetMaker(available) !== null

// ---- The card's tick ----

/** Whether the skill is offered in a project: its Evani.dev tab is shown (a hidden tab closes Evani.dev and its skills to the project's agents: evaniSkillsCore.ts). */
export const tmsAvailableIn = (hiddenTabs: readonly string[] | undefined): boolean => isTabShown(hiddenTabs, 'evanidev')

/** The engineer's own call, cleaned up: only ever for work, and only when it said true. */
export function tmsPickOf(intent: 'work' | 'question' | 'chat', modelSaid: unknown): boolean {
  return intent === 'work' && modelSaid === true
}

/**
 * The tick's value: the owner's own tick or untick when he made one, else the engineer's call.
 * `available: false` (the project's Evani.dev tab is hidden, so its skills aren't offered): never on.
 */
export function tmsSkillOf(
  answers: { tms?: boolean } | undefined,
  result: { intent?: 'work' | 'question' | 'chat'; tmsSkill?: boolean } | undefined,
  opts: { available?: boolean } = {}
): boolean {
  if (opts.available === false) return false
  if (!result || (result.intent && result.intent !== 'work')) return false
  return typeof answers?.tms === 'boolean' ? answers.tms : result.tmsSkill === true
}

// ---- The confirmed brief's line and the worker's directive ----

/** The confirmed brief's line (and the directive each worker of the job gets). */
export const tmsLine = (target: TmsTarget): string => tmsDirective(target)

const outsideOriginal = (requestText: string | null | undefined): string => {
  const text = String(requestText ?? '')
  const start = text.indexOf('<original>\n')
  const end = start >= 0 ? text.indexOf('\n</original>', start) : -1
  return start >= 0 && end >= 0 ? text.slice(0, start) + text.slice(end) : text
}
const lineOf = (requestText: string | null | undefined): string | undefined =>
  outsideOriginal(requestText).split('\n').find((line) => line.startsWith(TMS_DIRECTIVE_HEAD))

/** Whether a confirmed request (its full message) has the tick on. The user's own words (inside <original>) never switch it on. */
export const tmsFlagged = (requestText: string | null | undefined): boolean => lineOf(requestText) !== undefined

/** The route a confirmed request carries (code unless its line says Blender). */
export const tmsTargetInBrief = (requestText: string | null | undefined): TmsTarget => (lineOf(requestText)?.includes(TMS_ROUTE_BLENDER) ? 'blender' : 'code')

export const hasTmsDirective = (prompt: string | null | undefined): boolean => String(prompt ?? '').includes(TMS_DIRECTIVE_HEAD)

/** A worker prompt with the directive added once (the same text back when it is there already). */
export function withTmsDirective(prompt: string, target: TmsTarget): string {
  const p = String(prompt ?? '')
  if (hasTmsDirective(p)) return p
  return `${p.replace(/\s+$/, '')}\n\n${tmsDirective(target)}`
}

/** The harness's step for one worker launch of a job: the prompt with the directive when the job's confirmed brief has the tick on. */
export function tmsLaunchPrompt(prompt: string, jobBrief: string | null | undefined, worker = ''): string {
  if (!tmsFlagged(jobBrief) || /^research/i.test(worker)) return prompt
  return withTmsDirective(prompt, tmsTargetInBrief(jobBrief))
}

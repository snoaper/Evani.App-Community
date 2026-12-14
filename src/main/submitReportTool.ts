// Stage 6 T10: submit_report, a helper's one report form (docs/refactor/stage6-tools.md 3.4, DELIVERY-024). One definition
// on every engine: the Claude Code `vibedeck` server (Claude, Evani Cloud, models of the owner's own) and the OpenAI
// helpers' endpoint (its shared desk serves these very definitions). Offered while tools.reports is on. What it does is
// reportDesk.ts's (registered here, so this file stays light, like planTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { SUBMIT_REPORT_TOOL } from '../shared/reportForm'
import type { ToolResult } from './planCore'
import { reportsOn } from './reportsMode'
import { MEANING_LINE } from '../shared/bible/reports' // words: the Evani Bible
import { lessonsOn } from './lessonMemoryMode'

// On the no-card list (orchestrator.ts allowedVibedeckTools): a coordinate tool, it raises no Allow card.
export const SUBMIT_REPORT_TOOL_FULL_NAMES: readonly string[] = [`mcp__vibedeck__${SUBMIT_REPORT_TOOL}`]

export const SUBMIT_REPORT_DESCRIPTION =
  'End your work with this: your final report as one form. Evani.App saves it on your task the moment it arrives, shows it, decides how your task ended from its fields and passes it to the orchestrator. ' +
  'Only what_changed is required; fill every other part you can. The three plain lines are for the user, who is not technical: no file names, paths, code or jargon in them. ' +
  'files: every file you changed or made, one full path each. acceptance: one entry per acceptance criterion that is yours, met or not, with its evidence (outside: true for one that is not your work). ' +
  'decision: only if the user must decide something before work can go on. After it answers, end your turn with the text it gives back.'

const checkShape = z.object({
  check: z.string().describe('The check you ran: a test, type-check, lint or build command, or what you looked at.'),
  // A plain string, read leniently (reportForm.ts readReportForm): a report is never refused for a word like "pass".
  result: z.string().describe('Its result after your last change: passed, failed or not run.'),
  detail: z.string().optional().describe('A short note: what it showed, or why it could not run.')
})
const criterionShape = z.object({
  criterion: z.string().describe('The acceptance criterion, in its own words.'),
  met: z.boolean().describe('Whether your work meets it now.'),
  evidence: z.string().optional().describe('How you know: the check that shows it, or what is missing.'),
  outside: z.boolean().optional().describe('true when it is not your work (another helper’s, or outside your brief).')
})
const decisionShape = z.object({
  question: z.string().describe('One plain question for the user, ending with a question mark.'),
  situation: z.string().optional().describe('Which job you are doing and what was happening when this came up, in one or two plain sentences (ASK-20). Needed for the decision to reach the user.'),
  why: z.string().optional().describe('Why you need it, in one plain sentence.'),
  options: z.array(z.object({ label: z.string().describe('A short label.'), effect: z.string().optional().describe('What happens if the user picks it.') })).describe('Two to five options.'),
  recommended: z.number().int().optional().describe('The option you recommend, counting from 1.'),
  recommended_reason: z.string().optional().describe('One plain line: why.'),
  details: z.string().optional().describe('Technical detail, if needed at all.')
})

export const submitReportShape = {
  whats_different: z.string().optional().describe('For the user: what now behaves differently for them, as they would notice it, in one or two sentences.'),
  what_to_check: z.string().optional().describe('For the user: one thing they can see or try and where, ending with a yes-or-no question; or start with "Nothing to try yet:" and say why and when it will show.'),
  what_it_means: z.string().optional().describe(`For the user: ${MEANING_LINE}, in one sentence.`),
  what_changed: z.string().describe('What changed, in a sentence or two (required).'),
  checks: z.array(checkShape).optional().describe('Each check you ran after your last change, and its result.'),
  files: z.array(z.string()).optional().describe('Every file you changed or made, one full path each (outputs to look at too: renders, screenshots, pages).'),
  acceptance: z.array(criterionShape).optional().describe('One entry per acceptance criterion that is yours.'),
  notes: z.string().optional().describe('Anything the user or orchestrator must know that has no field above.'),
  decision: decisionShape.optional().describe('Only if the user must decide something before work can go on.')
}

// Per-project lessons (src/shared/lessonMemory.ts, REP-08): offered only while they are on, so with the switch off the form
// is exactly as before. Validated, merged and stored by Evani.App's code (lessonMemory.ts), never trusted as given.
export const lessonReportShape = {
  lesson: z.union([
    z.object({
      cue: z.string().describe('When it applies, in general words (at most 120 characters; see REP-08).'),
      lesson: z.string().describe('The lesson itself (at most 300 characters; see REP-08).'),
      evidence: z.string().describe('Its evidence from this job (at most 200 characters; see REP-08).'),
      confidence: z.string().describe('high, medium or low.')
    }),
    z.literal('NO_ENTRY')
  ]).optional().describe('One lesson for later jobs in this project, or "NO_ENTRY" when you cannot name the moment in this job that taught it.'),
  lesson_votes: z.array(z.object({ id: z.string().describe('A lesson id you were shown, e.g. L-ab12cd.'), vote: z.string().describe('helped, misled or unused.') })).optional().describe('Your vote on each earlier lesson you were shown.')
}

type ReportHandler = (projectId: string, args: unknown, extra: unknown) => ToolResult
let handler: ReportHandler | null = null
export function setSubmitReportHandler(h: ReportHandler | null): void {
  handler = h
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Reports as a form are not available right now: write your report as your final message instead.' }], isError: true }

export function submitReportTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!reportsOn()) return []
  const shape = lessonsOn() ? { ...submitReportShape, ...lessonReportShape } : submitReportShape
  return [tool(SUBMIT_REPORT_TOOL, SUBMIT_REPORT_DESCRIPTION, shape, async (args, extra) => (handler ? handler(project.id, args, extra) : unavailable))]
}

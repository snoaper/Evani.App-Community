// The share_root_cause tool's definition (src/shared/fiveWhys.ts), for each project's in-process
// `vibedeck` MCP server (orchestrator.ts projectVibedeckTools): workers inherit it, Codex workers get it
// through codexSharedTools.ts. What it does lives in rootCause.ts (which registers itself here) and
// rootCauseCore.ts; this file stays light (no import cycles), like askOrchestratorTool.ts.

import { z } from 'zod'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { FIVE_WHYS_TITLE, MAX_CAUSES, MAX_WHYS, SHARE_ROOT_CAUSE_TOOL } from '../shared/fiveWhys'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

let handler: ((project: Project, args: unknown, extra: unknown) => ToolResult) | null = null
export function setRootCauseHandler(h: typeof handler): void {
  handler = h
}

const DESCRIPTION =
  `Post your 5 Whys root-cause report for a problem task to the orchestrator chat, before your first code edit (rule WORK-19 has its full words). ` +
  `It shows as an information-only card ("${FIVE_WHYS_TITLE}") with a comment box: it is not an approval and nothing waits for a reply, so carry straight on with the fix. ` +
  `Each step is a "Why …?" question that asks why the answer before it is so, with a short answer and its evidence: at most ${MAX_WHYS} (fewer is fine; the card shows the rest as "Not yet established", so never pad), and at most ${MAX_CAUSES} causes (prefer one). ` +
  `Call it again for the same report once the fix is made and checked (WORK-19 says how): it updates your task's card in place (fix_applied true, planned_fix as what changed, verification), and you give only what changed. ` +
  `One card per task: a worker taking your task over updates it too, another task's card is never changed, and sending the same report again changes nothing and is refused. ` +
  `A measured why needs evidence, an inferred why needs a reason, a file needs its line numbers and must exist, and a verification only counts with the output you ran. ` +
  `Title, impact, questions, answers, root cause and fix are written for a reader who does not code (WORK-19 says how); evidence, reasons and details are technical and shown only under closed links.`

const evidence = z.object({
  kind: z.enum(['file', 'log', 'record', 'output']).describe('file: a path in the project; log: a log line; record: a record id; output: the output of a test or command you ran.'),
  ref: z.string().max(1000).describe('The file path, the log line, the record id, or the (short) output.'),
  lines: z.string().max(60).optional().describe('For a file: the line number(s) you looked at, like "42" or "120-135".')
})

const shape = {
  fault_title: z.string().max(200).optional().describe('The fault as a short plain title, like "Passing phone checks reported as failures". Required on the first call.'),
  impact: z.string().max(600).optional().describe('One plain sentence: what the problem blocks or costs. Required on the first call.'),
  problem: z.string().max(2000).optional().describe('Optional: what goes wrong, as the user sees it, in one or two plain sentences (the impact sentence is used when left out).'),
  causes: z
    .array(
      z.object({
        whys: z
          .array(
            // A bare string is accepted here only so that it is refused with a clear reason, not a schema error.
            z.union([
              z.object({
                question: z.string().max(400).describe('The Why question, starting "Why" and ending "?": it asks why the answer before it is so (Why 1: why the problem the user sees happens).'),
                why: z.string().max(1000).describe('The short answer to that question in plain everyday words.'),
                basis: z.enum(['measured', 'inferred']).describe('measured: you saw it (give evidence). inferred: you reasoned it (give a reason). Never call a guess measured.'),
                certainty: z.enum(['high', 'medium', 'low']).describe('How sure you are of this step.'),
                evidence: z.array(evidence).max(6).optional().describe('What you looked at. Required when measured.'),
                reason: z.string().max(1000).optional().describe('Required when inferred: why this is a reasoned step and what you could not see.')
              }),
              z.string().max(1000)
            ])
          )
          .max(10)
          .describe(`The Why steps, from what the user sees down to the cause: at most ${MAX_WHYS}, fewer is fine, never padded to five.`),
        root_cause: z.string().max(1000).describe('The root cause that chain reached, in plain words.')
      })
    )
    .max(6)
    .optional()
    .describe(`One cause, or separate ones (at most ${MAX_CAUSES}) only when the evidence really splits. Required on the first call; leave out when updating.`),
  planned_fix: z.string().max(2000).optional().describe('What you are doing about it, in plain words; once the fix is applied, what changed. Required on the first call.'),
  fix_applied: z.boolean().optional().describe('true once the fix is made (false or left out: planned only).'),
  verification: z
    .object({
      result: z.enum(['passed', 'failed']).describe('The result of the check you ran on the real fix.'),
      summary: z.string().max(800).describe('What was checked and what it showed, in plain words.'),
      evidence: z.array(evidence).min(1).max(6).describe('The output you checked (kind output, or a log or record). Without it the card never says verified.')
    })
    .optional()
    .describe('The check of the applied fix. Only after fix_applied is true.'),
  reply_needed: z.boolean().optional().describe('true only when the user must answer something for the work to go on (left out: no reply needed).'),
  details: z.string().max(4000).optional().describe('Optional technical detail (files, functions, logs). Shown only under the card’s closed Details section.')
}

export function rootCauseTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(SHARE_ROOT_CAUSE_TOOL, DESCRIPTION, shape, async (args, extra) =>
    handler ? handler(project, args, extra) : { content: [{ type: 'text', text: 'The 5 Whys card is not available right now; go on with the fix and give the analysis in your report.' }], isError: true }
  )
}

// The research_resolve tool for each project's in-process `vibedeck` MCP server
// (orchestrator.ts): the orchestrator closes a research report's decision card once the
// work it was for has started or is done. What it does lives in researchCore.ts (resolve),
// wired up by research.ts, which registers itself here; this file stays light so
// orchestrator.ts can import it without an import cycle (like threadTidyTool.ts).
// Bound to the calling project: it closes that project's own cards only. It never deletes a report.
// research_save: the research worker saves its own report (only there, only .md, name from its topic).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { MAX_SAVED_REPORT_CHARS, RESEARCH_TOOL_NAMES, RESOLVE_DESCRIPTION, SAVE_DESCRIPTION } from './researchCore'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface ResearchDesk {
  resolve(projectId: string, report: string, reason: string, forTask?: string, ownerWords?: string): { ok: boolean; text: string }
  // research_save: the research worker's own report into .vibedeck/research (researchCore.ts saveDraft).
  save?(projectId: string, report: string): { ok: boolean; text: string }
  // A worker start whose title or brief names a report whose card still waits for the owner's picks (ORCH-39): the
  // refusal's words, or undefined to let it start (researchCore.ts waitingPicksFor).
  waitingPicks?(projectId: string, text: string): string | undefined
}

let desk: ResearchDesk | null = null
export function setResearchDesk(d: ResearchDesk | null): void {
  desk = d
}

// For the worker-start checks (workerAccount.ts), every engine: undefined when nothing waits, or no desk is set.
export function researchPicksRefusal(projectId: string, text: string): string | undefined {
  try {
    return desk?.waitingPicks?.(projectId, text)
  } catch {
    return undefined
  }
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export const resolveShape = {
  report: z.string().min(1).max(300).describe("The report: its .vibedeck/research file path or file name, or its topic title"),
  reason: z.string().min(3).max(200).describe('A short plain reason, e.g. "Built the Monitor button from it"'),
  for_task: z.string().max(200).optional().describe("Optional: words of the title of the request (or of its worker's task) whose \"Research first\" choice waits for this report"),
  owner_words: z.string().max(300).optional().describe("Only when the owner chose the approaches in his own chat message instead of on the card: his words, quoted exactly (Evani.App checks he sent them)")
}

// One input only: the report. There is no path: the file name comes from its topic, in .vibedeck/research.
export const saveShape = {
  report: z.string().min(1).max(MAX_SAVED_REPORT_CHARS).describe('Your whole Prior art report, in the required "## Prior art: …" format')
}

export function researchTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(RESEARCH_TOOL_NAMES.resolve, RESOLVE_DESCRIPTION, resolveShape, async (args) => {
      if (!desk) return text('Research cards are not available right now.', true)
      const r = desk.resolve(project.id, args.report, args.reason, typeof args.for_task === 'string' ? args.for_task : undefined, typeof args.owner_words === 'string' ? args.owner_words : undefined)
      return text(r.text, !r.ok)
    }),
    tool(RESEARCH_TOOL_NAMES.save, SAVE_DESCRIPTION, saveShape, async (args) => {
      if (!desk?.save) return text('Saving reports is not available right now; your final report is saved when you finish.', true)
      const r = desk.save(project.id, String(args.report ?? ''))
      return text(r.text, !r.ok)
    })
  ]
}

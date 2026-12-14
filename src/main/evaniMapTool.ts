// The evani_map tool, for each project's in-process `vibedeck` MCP server (orchestrator.ts projectVibedeckTools): one
// call, one answer from Evani.Map, the project's knowledge graph (docs/evani-map.md "For helpers"). Read-only and
// without a card: it reads the map, never the project's files, and changes nothing; an ambiguous name is refused, never
// guessed (see TOOL-40). src/main/evaniMap.ts registers the desk; this file stays light so orchestrator.ts can import it
// without an import cycle (like diskTool.ts and resourceTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { EVANI_MAP_TOOL_DESCRIPTION, EVANI_MAP_TOOL_NAME, MAP_QUERY_KINDS, mapAnswerText, type MapAnswer, type MapQuery } from '../shared/evaniMap'
import type { Project } from '../shared/types'

export interface EvaniMapToolDesk {
  ask(projectId: string, query: MapQuery, o?: { waitMs?: number }): Promise<MapAnswer>
  startNote?(projectId: string, brief: string, o?: { waitMs?: number }): Promise<string>
}

let desk: EvaniMapToolDesk | null = null
export function setEvaniMapDesk(d: EvaniMapToolDesk | null): void {
  desk = d
}

/**
 * A helper's start-up summary (orchestrator.ts workerStart): the map's ranked files around the ones its brief names, with
 * one line on the tool. What the map has now, within two seconds, else nothing: it never holds up a start.
 */
export async function evaniMapStartNote(projectId: string, brief: string, capMs = 2000): Promise<string> {
  if (!desk?.startNote) return ''
  try {
    return await Promise.race([desk.startNote(projectId, brief, { waitMs: 0 }), new Promise<string>((r) => setTimeout(() => r(''), capMs))])
  } catch {
    return ''
  }
}

/** How long a call waits for a project's first read before saying "not ready" (a later call then answers at once). */
export const EVANI_MAP_TOOL_WAIT_MS = 45_000

export interface EvaniMapToolArgs {
  query: string
  target?: string
  to?: string
  files?: string[]
  limit?: number
  budget?: number
}

/** The tool's work, apart from the SDK (the tests call it; so does the OpenAI helpers' shared-tools endpoint). */
export async function runEvaniMapTool(projectId: string, args: EvaniMapToolArgs): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  const say = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) })
  if (!desk) return say('Evani.Map is not available right now. Search the files instead.')
  const query = String(args.query ?? '').trim().toLowerCase().replace('neighbors', 'neighbours') as MapQuery['query']
  if (!MAP_QUERY_KINDS.includes(query)) return say(`Unknown query "${args.query}". Use one of: ${MAP_QUERY_KINDS.join(', ')}.`, true)
  try {
    const answer = await desk.ask(
      projectId,
      { query, ...(args.target ? { target: args.target } : {}), ...(args.to ? { to: args.to } : {}), ...(args.files?.length ? { files: args.files.slice(0, 40) } : {}), ...(args.limit ? { limit: args.limit } : {}), ...(args.budget ? { budget: args.budget } : {}) },
      { waitMs: EVANI_MAP_TOOL_WAIT_MS }
    )
    // A refusal (ambiguous, not found, not ready) is an answer the agent acts on, not a failed step.
    return say(mapAnswerText(answer), !answer.ok && (answer.reason === 'bad-request' || answer.reason === 'failed'))
  } catch (e) {
    return say(`Evani.Map could not answer (${String((e as Error)?.message ?? e).slice(0, 160)}). Search the files instead.`, true)
  }
}

export function evaniMapTools(project: Pick<Project, 'id'>): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      EVANI_MAP_TOOL_NAME,
      EVANI_MAP_TOOL_DESCRIPTION,
      {
        query: z.enum(MAP_QUERY_KINDS as [string, ...string[]]).describe('What to ask: references, neighbours, path, cluster, explain, summary, report or status.'),
        target: z.string().max(400).optional().describe('A path (src/main/store.ts), a path’s ending, a symbol name, path#name or pkg:name. Not needed for summary, report and status.'),
        to: z.string().max(400).optional().describe('For path: the other end.'),
        files: z.array(z.string().max(400)).max(40).optional().describe('For summary: the files or folders in hand; the summary is ranked around them.'),
        limit: z.number().int().min(1).max(200).optional().describe('How many rows at most (default 30).'),
        budget: z.number().int().min(50).max(4000).optional().describe('For summary: about how many tokens (default 500).')
      },
      async (args) => runEvaniMapTool(project.id, args as EvaniMapToolArgs)
    )
  ]
}

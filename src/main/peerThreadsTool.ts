// The other PC's jobs in a synced project, for each project's in-process `vibedeck` MCP server (orchestrator.ts):
// list_other_pc_threads and get_other_pc_thread (ORCH-38; words and shapes: src/shared/peerThreads.ts). They ask the
// sync engine (projectSync.ts registers itself here, so this file stays light and orchestrator.ts imports it without
// an import cycle, like threadOverviewTool.ts). Both are bound to the calling project and never change anything,
// here or on the other PC.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { THREAD_FILTERS, type ThreadFilter } from '../shared/threadOverview'
import { GET_PEER_DESCRIPTION, LIST_PEER_DESCRIPTION, PEER_TOOL_NAMES, peerAnswerText, type PeerThreadsResult } from '../shared/peerThreads'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type PeerQuestion = { what: 'list'; filter?: string } | { what: 'get'; id: string; pc?: string }

export interface PeerThreadsDesk {
  ask(projectId: string, q: PeerQuestion): Promise<PeerThreadsResult>
}

let desk: PeerThreadsDesk | null = null
export function setPeerThreadsDesk(d: PeerThreadsDesk | null): void {
  desk = d
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
// No sync engine (a test copy, or before it started): the same plain answer as a project that isn't synced.
const notReady = (): ToolResult => text(peerAnswerText({ state: 'not-running', pcs: [] }, 'list').text)

export const peerListShape = {
  status: z.enum(THREAD_FILTERS as unknown as [ThreadFilter, ...ThreadFilter[]]).optional().describe('Only threads in this status on the other PC, as for list_threads. Leave out for every thread.')
}
export const peerGetShape = {
  id: z.string().min(1).max(200).describe('A thread id from list_other_pc_threads'),
  pc: z.string().min(1).max(80).optional().describe('The other PC\'s name as list_other_pc_threads shows it (when several PCs are synced)')
}

export function peerThreadsTools(project: Project): SdkMcpToolDefinition<any>[] {
  const run = async (what: 'list' | 'get', q: PeerQuestion): Promise<ToolResult> => {
    if (!desk) return notReady()
    try {
      const r = peerAnswerText(await desk.ask(project.id, q), what)
      return text(r.text, r.isError)
    } catch (e) {
      return text(`Could not ask the other PC: ${e instanceof Error ? e.message : String(e)}`, true)
    }
  }
  return [
    tool(PEER_TOOL_NAMES.list, LIST_PEER_DESCRIPTION, peerListShape, async (args) => run('list', { what: 'list', ...(args.status ? { filter: args.status } : {}) })),
    tool(PEER_TOOL_NAMES.get, GET_PEER_DESCRIPTION, peerGetShape, async (args) => run('get', { what: 'get', id: args.id, ...(args.pc ? { pc: args.pc } : {}) }))
  ]
}

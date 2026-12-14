// The disk_scan tool: EVANI AI's alone (2 Dec 2026, see SAFE-46). In her chat it looks at every project together and shows the Disk clean-up
// tab's all-projects view inline (DiskAllChatCard.tsx), with every project's Keep and Remove lists; the owner's “Clean up
// now” removes what is marked Remove (SAFE-52). The tool takes no item, tick or path: the agent can't choose or delete anything (src/shared/diskPicks.ts).
// A project's orchestrator and helpers get no disk tool: diskTools() hands them none. diskClean.ts registers the desk;
// this file stays light so orchestrator.ts can import it without an import cycle (like resourceTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { DISK_SCAN_TOOL_NAME } from '../shared/diskRetention'
import { isAssistant } from '../shared/assistant'
import type { Project } from '../shared/types'

export const DISK_SCAN_ALL_DESCRIPTION =
  'Check the disk space of every Evani.App project on every drive it uses (the same check as the Disk clean-up tab’s Check again), and show that Disk clean-up view in this chat. ' +
  'Returns a short summary: totals by kind, the biggest projects, what each could free and how the items sort (can go, still needed, unknown origin). ' +
  'Read-only: it deletes nothing, and you cannot delete anything. To free space, say what could go; the user presses “Clean up now” in the view, which removes everything marked Remove with no questions (it also runs by itself once a week). ' +
  'A full check can take several minutes; look_again false shows the last check at once.'

export interface DiskDesk {
  scanText(projectId: string, o?: { lookAgain?: boolean }): Promise<string>
}

let desk: DiskDesk | null = null
export function setDiskDesk(d: DiskDesk | null): void {
  desk = d
}

const run = async (projectId: string, o?: { lookAgain?: boolean }) => {
  if (!desk) return { content: [{ type: 'text' as const, text: 'Disk clean-up is not available right now.' }] }
  try {
    return { content: [{ type: 'text' as const, text: await desk.scanText(projectId, o) }] }
  } catch (e) {
    return { content: [{ type: 'text' as const, text: `The disk check failed (${(e as Error).message}).` }], isError: true }
  }
}

// EVANI AI's chat only; a project gets none.
export function diskTools(project: Pick<Project, 'id'>): SdkMcpToolDefinition<any>[] {
  if (!isAssistant(project)) return []
  return [
    tool(
      DISK_SCAN_TOOL_NAME,
      DISK_SCAN_ALL_DESCRIPTION,
      { look_again: z.boolean().optional().describe('false: show the last full check without looking again (quick). Default true: check every project now.') },
      async (args) => run(project.id, { lookAgain: args.look_again !== false })
    )
  ]
}

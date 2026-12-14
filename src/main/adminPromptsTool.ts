// The run_as_admin and request_admin_for_job tools for each project's in-process `vibedeck` MCP server
// (orchestrator.ts projectVibedeckTools; helpers only: exec tools, never the orchestrator's). What they do lives in
// adminPrompts.ts and adminJobs.ts, which register here (setAdminDesk); the order of run_as_admin's checks is
// adminPromptsCore.ts's, the rule SAFE-33. This file stays light so orchestrator.ts can import it without pulling in
// Electron, like mcpAddTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { PURPOSE_MAX, REQUEST_ADMIN_TOOL_NAME, STEPS_MAX, STEP_MAX } from '../shared/adminJobs'
import type { Project } from '../shared/types'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export const ADMIN_TOOL_NAME = 'run_as_admin'
export const ADMIN_TOOL_FULL_NAME = `mcp__vibedeck__${ADMIN_TOOL_NAME}`

export interface AdminDesk {
  run(project: Project, args: { command: string; cwd?: string; timeout_minutes?: number; reason?: string }, extra: unknown): Promise<ToolResult>
  requestJob(project: Project, args: { purpose: string; expected_steps?: string[] }, extra: unknown): Promise<ToolResult>
}

let desk: AdminDesk | null = null
export function setAdminDesk(d: AdminDesk | null): void {
  desk = d
}

const DESCRIPTION =
  'Run one PowerShell command, written out in full, as administrator on this PC (Windows only). Only for a job the owner said yes to with request_admin_for_job; off, not available or not approved, nothing runs and the answer says what to do. ' +
  'Evani.App’s checks, the spend gate and a deny list come first: some commands are refused, a few always ask the owner for that command alone (on his phone, or Windows’ own prompt), and every command is logged for him. See SAFE-33 for when to use it.'

const REQUEST_DESCRIPTION =
  'At the start of a job that will need administrator rights on this PC: ask the owner once for owner-approved admin work for this whole job. Evani.App shows its own card (your purpose and steps quoted as yours) in the app and on his phone; it waits for his answer. ' +
  'A yes lets run_as_admin work for this job until it ends (at most 8 hours) or he revokes it; a No means carry on without admin. Ask once per job. See SAFE-33.'

const unavailable = (what: string): ToolResult => ({ content: [{ type: 'text', text: `${what} isn’t available in this copy of Evani.App. Run admin steps the usual way: Windows asks the owner.` }], isError: true })

export function adminTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      ADMIN_TOOL_NAME,
      DESCRIPTION,
      {
        command: z.string().describe('The PowerShell command, written out in full (no -EncodedCommand, no Invoke-Expression), e.g. reg add HKLM\\SOFTWARE\\Demo /v Ready /d 1 /f'),
        cwd: z.string().optional().describe('The folder it runs in (default: the system folder)'),
        timeout_minutes: z.number().optional().describe('Its time limit in minutes, 1 to 30 (default 10); it is stopped after that'),
        reason: z.string().optional().describe('One plain line: what it is for. Not shown in Windows’ prompt: Evani.App writes that itself, with the command')
      },
      async (args, extra) => {
        if (!desk) return unavailable('Running commands as administrator')
        try {
          return await desk.run(project, args, extra)
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work, and nothing was run as administrator: ${(e as Error).message}` }], isError: true }
        }
      }
    ),
    tool(
      REQUEST_ADMIN_TOOL_NAME,
      REQUEST_DESCRIPTION,
      {
        purpose: z.string().describe(`One plain line, at most ${PURPOSE_MAX} characters: what this job needs administrator rights for (shown to the owner as your own words)`),
        expected_steps: z.array(z.string()).optional().describe(`Up to ${STEPS_MAX} short lines (at most ${STEP_MAX} characters each): the admin steps you expect, e.g. "Install Node.js for all users"`)
      },
      async (args, extra) => {
        if (!desk) return unavailable('Owner-approved admin work')
        try {
          return await desk.requestJob(project, args, extra)
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work, and nothing was asked or approved: ${(e as Error).message}` }], isError: true }
        }
      }
    )
  ]
}

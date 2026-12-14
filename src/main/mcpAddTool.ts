// The mcp_add tool for each project's in-process `vibedeck` MCP server (orchestrator.ts projectVibedeckTools;
// its workers inherit it, Codex workers get it through codexSharedTools.ts). What it does lives in mcpAdd.ts,
// which registers itself here (setMcpAddDesk); the rules are in mcpAddCore.ts and the Evani Bible (TOOL-27).
// This file stays light so orchestrator.ts can import it without pulling in the chat (import cycles), like
// modelProviderTool.ts. No argument takes a key: a key is named (key_name) and comes from the key vault.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export const MCP_ADD_TOOL_NAME = 'mcp_add'
// No Allow card of its own: it always asks the owner on its own card first.
export const MCP_ADD_TOOL_FULL_NAME = `mcp__vibedeck__${MCP_ADD_TOOL_NAME}`

export interface McpAddDesk {
  add(projectId: string, args: unknown, extra: unknown): Promise<ToolResult>
}

let desk: McpAddDesk | null = null
export function setMcpAddDesk(d: McpAddDesk | null): void {
  desk = d
}

const DESCRIPTION =
  'Add a remote MCP server (an http or https address) to this project, from an "Add the … MCP server to Evani.App" instruction the user pasted (TOOL-27; template: docs/add-an-mcp-to-evani.md). ' +
  'Evani.App shows the user one card naming the server and its address; only their own click adds it. It is switched on for this project only and reaches new sessions here. ' +
  'sign_in "browser": no key; OAuth runs on first connection. sign_in "key": key_name as key_list shows it, never the value. ' +
  'A key missing from the vault is refused with what to tell the user. ' +
  'On a server this project already has, sign_in "browser" (url left out or the same) raises the owner’s card to sign it in on the usage accounts instead (TOOL-37): use it when a helper hits "requires authentication".'

export function mcpAddTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      MCP_ADD_TOOL_NAME,
      DESCRIPTION,
      {
        name: z.string().describe('The server’s short name, as the instruction gives it, e.g. "chimpvibe" (letters, digits, - or _).'),
        url: z.string().optional().describe('The server’s address, e.g. https://chimpvibe.dev/mcp. May be left out to sign in a server this project already has.'),
        sign_in: z.enum(['browser', 'key']).describe('"browser": the user signs in in their browser. "key": a key from the user’s key vault (key_name).'),
        key_name: z.string().optional().describe('Only for sign_in "key": the key’s name in the user’s key vault (key_list). Never the key itself.'),
        header: z.string().optional().describe('Only for sign_in "key": the header the key goes in. Default Authorization.'),
        key_prefix: z.string().optional().describe('Only for sign_in "key": text before the key in that header. Default "Bearer " for Authorization, none for other headers.'),
        provider: z.string().optional().describe('Who the instruction is from, as it says (e.g. "ChimpVibe"), for the card.'),
        accounts: z.array(z.string()).optional().describe('For sign_in "browser" (TOOL-37): the usage accounts to sign it in on, Claude or OpenAI, as Settings › Accounts names them ("Account 2", "#3 OpenAI"). An OpenAI account gets it in its own Codex sign-in. Left out: every Claude account where it needs signing in.')
      },
      async (args, extra) => {
        if (!desk) return { content: [{ type: 'text', text: 'Adding MCP servers isn’t available right now.' }], isError: true }
        try {
          return await desk.add(project.id, args, extra)
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true }
        }
      }
    )
  ]
}

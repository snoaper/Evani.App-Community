// The browser_make_image tool for each project's in-process `vibedeck` MCP server (orchestrator.ts); Claude workers
// get it there and Codex workers get the same definition (codexSharedTools.ts). What it does: googlePictureCore.ts;
// googlePictureDesk.ts wires it to the Browser tab and registers itself here, so this file stays light and
// orchestrator.ts can import it without an import cycle (like generateImageTool.ts).
// It is always listed (so an agent learns why when it can't be used) and refuses in plain words when the Settings
// switch is off, nobody is signed in to Google there, or Google shows a consent page or a bot check. No card: the
// switch is the owner's standing OK (TOOL-34), and it only writes its own picture inside the project.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { GOOGLE_PICTURE_DESCRIPTION, GOOGLE_PICTURE_TOOL, GOOGLE_PICTURE_TOOL_FULL_NAME } from '../shared/googlePictures'
import type { ToolResult } from './googlePictureCore'

export { GOOGLE_PICTURE_TOOL_FULL_NAME }

type Make = (projectId: string, args: unknown, signal?: AbortSignal) => Promise<ToolResult>
let make: Make | null = null
export function setGooglePictureDesk(fn: Make | null): void {
  make = fn
}
// The same path for Evani.commons' own reference pictures (commonsFlow.ts referenceMaker), its order's second maker.
export const googlePictureDesk = (): Make | null => make

const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}

export function googlePictureTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      GOOGLE_PICTURE_TOOL,
      GOOGLE_PICTURE_DESCRIPTION,
      {
        style: z.string().max(4000).describe('The art style, sent to Google first: medium, look, light, background, materials.'),
        template: z.string().max(1000).optional().describe('A template or reference picture inside the project (PNG, JPEG or WebP), sent second: the layout to follow, not the subject.'),
        request: z.string().max(8000).describe('What to make, sent last.'),
        save_to: z.string().max(300).optional().describe('A folder inside the project to save in (default generated-images/<a few words>). No hidden (".") folders.')
      },
      async (args, extra) => {
        if (!make) return { content: [{ type: 'text', text: 'Pictures with Google aren’t available right now. Use generate_image instead.' }], isError: true }
        try {
          return await make(project.id, args, signalOf(extra))
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true }
        }
      },
      { annotations: { title: 'Make a picture with Google AI Mode (Browser tab)', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }
    )
  ]
}

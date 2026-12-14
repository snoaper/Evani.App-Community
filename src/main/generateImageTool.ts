// The generate_image tool for each project's in-process `vibedeck` MCP server (orchestrator.ts): a Claude thread asks
// ChatGPT for a picture (src/shared/generatedImages.ts, generateImageCore.ts). What it does lives in
// generateImageDesk.ts, which registers itself here (setGenerateImageDesk); this file stays light so orchestrator.ts
// can import it without pulling in the chat (import cycles), like videoClipTool.ts.
//
// It is always listed (so the agent learns why when it can't be used), and refuses in plain words when ChatGPT isn't
// connected or the owner said no. It needs no permission card of its own from Claude Code: its own card (the first use
// in a project) is Evani.App's, and it only writes into the project's generated-images/ folder.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { GENERATE_IMAGE_DESCRIPTION, GENERATE_IMAGE_TOOL, GENERATE_IMAGE_TOOL_FULL_NAME } from '../shared/generatedImages'
import type { ToolResult } from './generateImageCore'

export { GENERATE_IMAGE_TOOL_FULL_NAME }

export interface GenerateImageDesk {
  // ownerClick: a custom tab's run the owner started with his own click on its Go (TOOL-26) covers this picture,
  // so the project's first-use card isn't shown (and nothing is remembered for the project).
  // saveIn: Evani.App's own code only: the folder the picture works in instead of the project's (generateImageCore.ts).
  generate(projectId: string, args: unknown, signal?: AbortSignal, o?: { ownerClick?: boolean; saveIn?: string }): Promise<ToolResult>
}

let desk: GenerateImageDesk | null = null
export function setGenerateImageDesk(d: GenerateImageDesk | null): void {
  desk = d
}
// The same desk for a custom tab's `images` ability (customTabs.ts; TOOL-26): the same path, card and checks.
export const generateImageDesk = (): GenerateImageDesk | null => desk

const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}

export function generateImageTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      GENERATE_IMAGE_TOOL,
      GENERATE_IMAGE_DESCRIPTION,
      {
        prompt: z.string().describe('What the picture shows: subject, setting, style, light and framing. One paragraph; no words to print in it unless they matter.'),
        transparent_background: z.boolean().optional().describe('true: a cut-out on a transparent background (an icon, a sprite, a sticker).'),
        reference_images: z.array(z.string()).max(4).optional().describe('Optional: up to 4 pictures in this project (paths like generated-images/x.png) for the new picture to match in style and look.')
      },
      async (args, extra) => {
        if (!desk) return { content: [{ type: 'text', text: 'Pictures from ChatGPT aren’t available right now.' }], isError: true }
        try {
          return await desk.generate(project.id, args, signalOf(extra))
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true }
        }
      },
      { annotations: { title: 'Make a picture with OpenAI (ChatGPT subscription)', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }
    )
  ]
}

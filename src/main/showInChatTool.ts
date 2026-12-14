// The show_in_chat tool's definition, for the orchestrator's in-process `vibedeck` MCP server (orchestrator.ts): it
// shows the owner something right inside the orchestrator's chat (the Evani Bible ORCH-35; src/shared/chatEmbeds.ts).
// What it does lives in chatEmbeds.ts (logic in chatEmbedsCore.ts), which registers itself here; this file stays light
// so orchestrator.ts can import it without import cycles, like appStudioReviewTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { MAX_EMBED_ITEMS, SHOW_IN_CHAT_TOOL } from '../shared/chatEmbeds'

export type ShowInChatArgs = { path?: string; url?: string; title?: string; items?: { path?: string; url?: string; title?: string }[] }
type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
type Handler = (project: Project, args: ShowInChatArgs) => Promise<ToolResult>

let handler: Handler | null = null
export function setShowInChatHandler(h: Handler): void {
  handler = h
}

export const SHOW_IN_CHAT_DESCRIPTION =
  'Show the owner something inside your chat, as a viewer under this step that opens by itself: a picture, a video, a 3D model (glb, gltf, fbx, obj, stl, ply), ' +
  'a web page (a page file, or a url: https, or http on this computer), a note (Markdown), text or code, a PDF, or any other file. ' +
  'Use it whenever you want the owner to look at something, instead of sending him to a tab or a folder (rule ORCH-35); use a tab only when he asks for one. ' +
  `path: a file (in the project, or absolute); url: an address; title: a few plain words. items: up to ${MAX_EMBED_ITEMS} of {path or url, title}, shown side by side to compare. ` +
  'Evani.App keeps its own copy of each file for as long as the chat is kept, so it still opens after the file is gone.'

const item = z.object({ path: z.string().max(1000).optional(), url: z.string().max(2000).optional(), title: z.string().max(200).optional() })

export const showInChatShape = {
  path: z.string().max(1000).optional(),
  url: z.string().max(2000).optional(),
  title: z.string().max(200).optional(),
  items: z.array(item).max(MAX_EMBED_ITEMS).optional()
}

export function showInChatTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    SHOW_IN_CHAT_TOOL,
    SHOW_IN_CHAT_DESCRIPTION,
    showInChatShape,
    async (args) => {
      if (!handler) return { content: [{ type: 'text' as const, text: 'show_in_chat is not available right now.' }], isError: true }
      try {
        return await handler(project, args as ShowInChatArgs)
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `show_in_chat failed: ${(e as Error).message}` }], isError: true }
      }
    },
    { alwaysLoad: true }
  )
}

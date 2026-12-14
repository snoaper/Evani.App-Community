// The Evani library tools for each project's in-process `vibedeck` MCP server
// (orchestrator.ts); its workers inherit them. What they do lives in
// evaniToolsCore.ts, wired up by evaniPlatform.ts, which registers itself here;
// this file stays light so orchestrator.ts can import it without an import cycle
// (like mailTool.ts). Bound to the project: downloads land in this project only,
// and publishing only ever shows the user a card.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import {
  CHECK_DESCRIPTION,
  DOWNLOAD_DESCRIPTION,
  EVANI_TOOL_NAMES,
  FORK_DESCRIPTION,
  LIST_DESCRIPTION,
  MINE_DESCRIPTION,
  PUBLISH_DESCRIPTION,
  SEARCH_DESCRIPTION,
  STATUS_DESCRIPTION,
  VERSION_DESCRIPTION,
  checkShape,
  downloadShape,
  forkShape,
  listShape,
  mineShape,
  publishShape,
  searchShape,
  statusShape,
  versionShape,
  type ToolResult
} from './evaniToolsCore'
import { OLD_SUBMIT_TOOL, retiredSubmitAnswer } from './commonsOldRetiredCore'

export interface EvaniToolHandlers {
  status(): Promise<ToolResult>
  search(args: unknown): Promise<ToolResult>
  list(args: unknown): Promise<ToolResult>
  mine(): Promise<ToolResult>
  download(projectId: string, args: unknown): Promise<ToolResult>
  fork(projectId: string, args: unknown): Promise<ToolResult>
  check(projectId: string, args: unknown): Promise<ToolResult>
  publish(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
  publishVersion(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
}

let handlers: EvaniToolHandlers | null = null

export function setEvaniToolHandlers(h: EvaniToolHandlers | null): void {
  handlers = h
}

// Evani.commons' old send tool, switched off (the owner's own card answer, 29 Nov 2026: "Switch it off"; Bible TOOL-05). It
// stays listed so a helper that calls it is told to use the Workshop instead of finding no tool; its only answer is the
// refusal (commonsOldRetiredCore.ts retiredSubmitAnswer): nothing is read, packed, uploaded or recorded.
export const COMMONS_SUBMIT_TOOL = OLD_SUBMIT_TOOL
export const COMMONS_SUBMIT_DESCRIPTION =
  'Switched off: always refuses and sends nothing. Evani.commons blocks reach Evani.app only through the Workshop in the Evani.commons tab, whose hand-in runs every check and sends to the owner’s approval queue (see TOOL-05). ' +
  'Returns JSON: { ok: false, code: -32090, reason: "old-board-retired", why }.'
// Any arguments are ignored (an older helper may still pass { folder }).
export const commonsSubmitShape = { folder: z.string().max(300).optional().describe('Ignored: this tool is switched off.') }
const retiredSubmit = (): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(retiredSubmitAnswer()) }], isError: true })

const unavailable: ToolResult = { content: [{ type: 'text', text: 'The Evani library tools are not available right now.' }], isError: true }
const callId = (extra: any): string | undefined => (typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined)

export function evaniTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(EVANI_TOOL_NAMES.status, STATUS_DESCRIPTION, statusShape, async () => (handlers ? handlers.status() : unavailable)),
    tool(EVANI_TOOL_NAMES.search, SEARCH_DESCRIPTION, searchShape, async (args) => (handlers ? handlers.search(args) : unavailable)),
    tool(EVANI_TOOL_NAMES.list, LIST_DESCRIPTION, listShape, async (args) => (handlers ? handlers.list(args) : unavailable)),
    tool(EVANI_TOOL_NAMES.mine, MINE_DESCRIPTION, mineShape, async () => (handlers ? handlers.mine() : unavailable)),
    tool(EVANI_TOOL_NAMES.download, DOWNLOAD_DESCRIPTION, downloadShape, async (args) => (handlers ? handlers.download(project.id, args) : unavailable)),
    tool(EVANI_TOOL_NAMES.fork, FORK_DESCRIPTION, forkShape, async (args) => (handlers ? handlers.fork(project.id, args) : unavailable)),
    tool(EVANI_TOOL_NAMES.check, CHECK_DESCRIPTION, checkShape, async (args) => (handlers ? handlers.check(project.id, args) : unavailable)),
    tool(EVANI_TOOL_NAMES.publish, PUBLISH_DESCRIPTION, publishShape, async (args, extra) => (handlers ? handlers.publish(project.id, args, callId(extra)) : unavailable)),
    tool(EVANI_TOOL_NAMES.version, VERSION_DESCRIPTION, versionShape, async (args, extra) => (handlers ? handlers.publishVersion(project.id, args, callId(extra)) : unavailable)),
    tool(COMMONS_SUBMIT_TOOL, COMMONS_SUBMIT_DESCRIPTION, commonsSubmitShape, async () => retiredSubmit())
  ]
}

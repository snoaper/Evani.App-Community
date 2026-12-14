// The request_phone_approval and cancel_phone_approval tools, for each project's in-process `vibedeck` MCP
// server (orchestrator.ts); workers inherit them, and Codex workers get the same definitions through
// codexSharedTools.ts. What they do lives in phoneApproval.ts (phoneApprovalCore.ts has the rules), which
// registers itself here; this file stays light so orchestrator.ts can import it without an import cycle.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { CAPTION_MAX, PHONE_APPROVAL_CANCEL_TOOL_FULL_NAME, PHONE_APPROVAL_CANCEL_TOOL_NAME, PHONE_APPROVAL_TOOL_FULL_NAME, PHONE_APPROVAL_TOOL_NAME, QUESTION_MAX } from '../shared/phoneApproval'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

interface Handlers {
  request(project: Project, args: { path: string; caption: string; question?: string }, extra: unknown): Promise<ToolResult>
  cancel(project: Project, args: { id: string }, extra: unknown): Promise<ToolResult> | ToolResult
}

let handlers: Handlers | null = null
export function setPhoneApprovalHandlers(h: Handlers): void {
  handlers = h
}

export const PHONE_APPROVAL_TOOL_FULL_NAMES = [PHONE_APPROVAL_TOOL_FULL_NAME, PHONE_APPROVAL_CANCEL_TOOL_FULL_NAME]

export const PHONE_APPROVAL_DESCRIPTION =
  'Send ONE screenshot or small file to the owner’s paired phone (Evani Remote) for approval, and wait for their Approve or Reject (with an optional comment). ' +
  'Phone approvals are always on: there is nothing to switch on, in any project or task. It works whenever a phone is paired and Evani Remote is on; otherwise it is refused and nothing is sent (use ask_user). ' +
  'Use it when the owner needs to SEE something to decide (a screenshot, a PDF, a document); use ask_user for ordinary questions. Files: PNG, JPEG, WebP, GIF, PDF, txt, md, csv, docx, xlsx, pptx, up to 10 MB (checked by content too). ' +
  'path: the file (absolute, or relative to the project folder). caption: what the owner is looking at, in plain words. question: optional, what to decide. ' +
  'It waits like ask_user with wait=true; past the wait it returns “Still waiting” with the approval id, and the answer comes to you later as a message. ' +
  `It expires after 24 hours. Call ${PHONE_APPROVAL_CANCEL_TOOL_NAME} with the id to call it off.`

export const PHONE_APPROVAL_CANCEL_DESCRIPTION =
  `Call off a phone approval you sent with ${PHONE_APPROVAL_TOOL_NAME} (its id). It is taken off the owner’s phone and its copy deleted.`

const refused = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

export function phoneApprovalTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      PHONE_APPROVAL_TOOL_NAME,
      PHONE_APPROVAL_DESCRIPTION,
      {
        path: z.string().min(1).max(1000).describe('The screenshot or file to send (absolute, or relative to the project folder)'),
        caption: z.string().min(1).max(CAPTION_MAX).describe('What the owner is looking at, in a few plain words; shown on the phone'),
        question: z.string().max(QUESTION_MAX).optional().describe('Optional: what to decide, in plain words (e.g. “Is the new menu right?”)')
      },
      async (args, extra) => (handlers ? handlers.request(project, args, extra) : refused('Phone approval is not available right now. Use ask_user instead.')),
      { annotations: { title: 'Ask for approval on the owner’s phone' } }
    ),
    tool(
      PHONE_APPROVAL_CANCEL_TOOL_NAME,
      PHONE_APPROVAL_CANCEL_DESCRIPTION,
      { id: z.string().min(1).max(200).describe('The approval id request_phone_approval gave you') },
      async (args, extra) => (handlers ? handlers.cancel(project, args, extra) : refused('Phone approval is not available right now.')),
      { annotations: { title: 'Call off a phone approval' } }
    )
  ]
}

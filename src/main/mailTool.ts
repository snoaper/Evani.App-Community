// The Mail tools (mail_add_account, mail_list_accounts, mail_remove_pending_account,
// mail_add_domain, mail_add_domain_inbox, mail_undo_domain_switch, mail_move_account) for each project's
// in-process `vibedeck` MCP server (orchestrator.ts); its workers inherit them. What they do
// lives in mailAgentCore.ts and mailInboxCore.ts, wired up by mail.ts, which registers itself
// here; this file stays light so orchestrator.ts can import it without an import cycle (like
// devicesTool.ts). No tool takes or returns a password or token: the user enters those on a card.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import {
  ADD_ACCOUNT_DESCRIPTION,
  ADD_DOMAIN_DESCRIPTION,
  ADD_DOMAIN_INBOX_DESCRIPTION,
  LIST_ACCOUNTS_DESCRIPTION,
  MAIL_TOOL_NAMES,
  MOVE_ACCOUNT_DESCRIPTION,
  REMOVE_PENDING_DESCRIPTION,
  UNDO_DOMAIN_SWITCH_DESCRIPTION,
  addAccountShape,
  addDomainInboxShape,
  addDomainShape,
  listAccountsShape,
  moveAccountShape,
  removePendingShape,
  undoDomainSwitchShape,
  type ToolResult
} from './mailAgentCore'

export interface MailToolDesk {
  add(projectId: string, args: unknown, toolUseId?: string): ToolResult
  list(projectId: string): ToolResult
  removePending(projectId: string, args: unknown): ToolResult
  addDomain(projectId: string, args: unknown, toolUseId?: string): ToolResult | Promise<ToolResult>
  addDomainInbox(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
  undoDomainSwitch(projectId: string, args: unknown, toolUseId?: string): ToolResult
  move(args: unknown): ToolResult
}

let desk: MailToolDesk | null = null

export function setMailToolDesk(d: MailToolDesk | null): void {
  desk = d
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Evani.Mail is not available right now.' }], isError: true }
const callId = (extra: any): string | undefined => (typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined)

// Bound to this project: an agent adds, lists and removes in its own project's Mail tab only.
// mail_move_account is the one that looks past it: it moves an account between Mail tabs (owner only).
export function mailTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(MAIL_TOOL_NAMES.add, ADD_ACCOUNT_DESCRIPTION, addAccountShape, async (args, extra) => (desk ? desk.add(project.id, args, callId(extra)) : unavailable)),
    tool(MAIL_TOOL_NAMES.list, LIST_ACCOUNTS_DESCRIPTION, listAccountsShape, async () => (desk ? desk.list(project.id) : unavailable)),
    tool(MAIL_TOOL_NAMES.remove, REMOVE_PENDING_DESCRIPTION, removePendingShape, async (args) => (desk ? desk.removePending(project.id, args) : unavailable)),
    tool(MAIL_TOOL_NAMES.domain, ADD_DOMAIN_DESCRIPTION, addDomainShape, async (args, extra) => (desk ? desk.addDomain(project.id, args, callId(extra)) : unavailable)),
    tool(MAIL_TOOL_NAMES.inbox, ADD_DOMAIN_INBOX_DESCRIPTION, addDomainInboxShape, async (args, extra) => (desk ? desk.addDomainInbox(project.id, args, callId(extra)) : unavailable)),
    tool(MAIL_TOOL_NAMES.undo, UNDO_DOMAIN_SWITCH_DESCRIPTION, undoDomainSwitchShape, async (args, extra) => (desk ? desk.undoDomainSwitch(project.id, args, callId(extra)) : unavailable)),
    tool(MAIL_TOOL_NAMES.move, MOVE_ACCOUNT_DESCRIPTION, moveAccountShape, async (args) => (desk ? desk.move(args) : unavailable))
  ]
}

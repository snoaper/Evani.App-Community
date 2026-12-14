// The password tools for each project's in-process `vibedeck` MCP server
// (orchestrator.ts). Agents can see which logins are saved (site and username)
// and add a new one. There is no tool that reveals, fills or uses a saved
// password: the user's decision, for now. passwordVault.ts sets the desk; this
// file stays light so orchestrator.ts can import it without an import cycle
// (like diskTool.ts). Refused while the project's Browser tab is hidden
// (tabTools.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { PASSWORD_LIMITS, PASSWORD_TOOL_NAMES, PASSWORDS_UI_READY, type PasswordInput } from '../shared/passwords'
import type { Project } from '../shared/types'

export interface PasswordDesk {
  status(): { available: boolean; problem?: string; count: number; offerToSave: boolean }
  list(filter?: string): { site: string; username: string; addedBy: string }[]
  add(input: PasswordInput, projectName: string): { site: string; username: string }
}

let desk: PasswordDesk | null = null
export function setPasswordDesk(d: PasswordDesk | null): void {
  desk = d
}

const NOT_USABLE =
  'Saved passwords can’t be read, filled or used by AI yet (the user’s choice). If a site needs a login, ask the user to sign in themselves in the Browser tab.'

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })

// Never let a password back out, even inside an error message.
export function scrubPassword(message: string, password: unknown): string {
  return typeof password === 'string' && password.length > 0 ? message.split(password).join('••••••••') : message
}

export function passwordTools(project: Pick<Project, 'id' | 'name'>): SdkMcpToolDefinition<any>[] {
  // Not yet: Settings > Passwords isn't there for the user to see what an agent saved.
  if (!PASSWORDS_UI_READY) return []
  return [
    tool(
      PASSWORD_TOOL_NAMES.status,
      'Say whether the user’s saved website logins (Settings > Passwords) are available and how many there are. ' + NOT_USABLE,
      {},
      async () => {
        if (!desk) return text('Saved passwords are not available right now.')
        try {
          return text(JSON.stringify({ ...desk.status(), canUsePasswords: false, note: NOT_USABLE }))
        } catch (e) {
          return text(`Saved passwords are not available (${(e as Error).message}).`, true)
        }
      },
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      PASSWORD_TOOL_NAMES.list,
      'List the user’s saved website logins: the site (exact origin, like https://example.com) and username only, never a password. ' +
        'Optional filter: part of a site address. ' +
        NOT_USABLE,
      { filter: z.string().max(200).optional() },
      async (args) => {
        if (!desk) return text('Saved passwords are not available right now.')
        try {
          const logins = desk.list(args.filter)
          return text(JSON.stringify({ logins, note: NOT_USABLE }))
        } catch (e) {
          return text(`Couldn’t list saved logins (${(e as Error).message}).`, true)
        }
      },
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      PASSWORD_TOOL_NAMES.add,
      'Save a new website login to the user’s encrypted password vault (Settings > Passwords), for example one you just created for them. ' +
        'site: the exact address the login is for (scheme, host and port count: https://example.com and https://example.com:8443 are different sites). ' +
        'It never replaces a saved login for the same site and username. The password is not shown back to you, and ' +
        NOT_USABLE.charAt(0).toLowerCase() +
        NOT_USABLE.slice(1),
      {
        site: z.string().min(1).max(2048),
        username: z.string().max(PASSWORD_LIMITS.usernameChars),
        password: z.string().min(1).max(PASSWORD_LIMITS.passwordChars),
        note: z.string().max(PASSWORD_LIMITS.noteChars).optional()
      },
      async (args) => {
        if (!desk) return text('Saved passwords are not available right now. Nothing was saved.', true)
        try {
          const saved = desk.add({ site: args.site, username: args.username, password: args.password, note: args.note }, project.name)
          return text(`Saved the login for ${saved.username || '(no username)'} on ${saved.site}. The user can see it in Settings > Passwords.`)
        } catch (e) {
          return text(scrubPassword(`Nothing was saved: ${(e as Error).message}`, args.password), true)
        }
      },
      { annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false } }
    )
  ]
}

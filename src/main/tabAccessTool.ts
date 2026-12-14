// The request_tab tool for each project's in-process `vibedeck` MCP server
// (orchestrator.ts); workers inherit it. It asks the user to show a tab they hid
// in the project, so its tools work again (tabAccessCore.ts has the rules;
// tabAccess.ts raises the card and registers itself here). This file stays light
// so orchestrator.ts can import it without an import cycle. Also the hook that
// refuses a hidden tab's tools (src/shared/tabTools.ts), read live on every step.

import { tool, type HookCallbackMatcher, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { REQUEST_TAB_TOOL_FULL_NAME, REQUEST_TAB_TOOL_NAME, tabToolDenial } from '../shared/tabTools'
import type { ToolResult } from './tabAccessCore'
import { getState } from './store'
import { hiddenTabsFor } from '../shared/projectTabs'
import { notInstalledTabs } from '../shared/tabCatalog'
import { labsOff } from '../shared/collab'

type Request = (projectId: string, agentId: string, tab: unknown, reason: unknown, signal?: AbortSignal) => Promise<ToolResult>
let request: Request | null = null
export function setTabRequest(fn: Request): void {
  request = fn
}

// Who called request_tab (the hook sees it first): tool use id -> agent id.
const callers = new Map<string, string>()

export const REQUEST_TAB_DESCRIPTION =
  'Ask the user to show a tab they hid in this project, so you can use its tools again (while a tab is hidden, its tools are refused). ' +
  'The user gets a card: "The agent wants to use the <tab> tab for: <reason>. Show it?" with Show / Keep hidden; only their own Show opens it. ' +
  'It waits for the answer and says what they chose; with no answer yet, carry on without the tab (a later Show still opens it). ' +
  'For an optional tab the user has not installed (X account, "x"), the same call offers an Install card instead (Install / Not now); only their own Install click installs it, and Not now means carry on without it. ' +
  'Only ask when you truly need the tab for the task. Tabs: mail, website, evanidev, motion, files, git, github, mcp, viewer, next, design, studio, costs, disk, browser, x, ' +
  'and custom tabs as "custom:<id>" (Threads is always shown).'

export function tabAccessTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      REQUEST_TAB_TOOL_NAME,
      REQUEST_TAB_DESCRIPTION,
      {
        tab: z.string().describe('The hidden tab, e.g. "mail" or "x" (its name as on the tab bar works too)'),
        reason: z.string().describe('What you need it for, in a few plain everyday words; the user sees it on the card')
      },
      async (args, extra: any) => {
        if (!request) return { content: [{ type: 'text', text: 'request_tab is not available right now. Carry on without the tab.' }], isError: true }
        const id = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : ''
        const agentId = (id && callers.get(id)) || 'orchestrator'
        if (id) callers.delete(id)
        return request(project.id, agentId, args.tab, args.reason, extra?.signal)
      },
      { annotations: { title: 'Ask to show a hidden tab' } }
    )
  ]
}

// The PreToolUse hook for a project's sessions: refuses a hidden tab's tools (read live, so a
// running session follows Customize tabs on its very next step), and notes who calls request_tab.
export function tabGuard(projectId: string): HookCallbackMatcher {
  return {
    hooks: [
      async (input: any) => {
        if (input?.hook_event_name === 'PreToolUse' && input.tool_name === REQUEST_TAB_TOOL_FULL_NAME && input.tool_use_id) {
          callers.set(String(input.tool_use_id), String(input.agent_id || 'orchestrator'))
          if (callers.size > 200) callers.delete(callers.keys().next().value!)
        }
        const s = getState()
        const hidden = hiddenTabsFor(s.projects.find((p) => p.id === projectId), s.settings)
        return tabToolDenial(hidden, input, notInstalledTabs(s.settings), labsOff(s.settings)) as any
      }
    ]
  }
}

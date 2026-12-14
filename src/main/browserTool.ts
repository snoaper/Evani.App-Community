// The browser_* tools for each project's in-process `vibedeck` MCP server
// (orchestrator.ts); Claude workers inherit them and Codex workers get the same
// definitions (codexSharedTools.ts). They read and control the page open in the
// project's Browser tab. The shapes are in browserToolCore.ts; browserSites.ts runs
// them (the per-site OK, then the page: browser.ts) and registers itself here, so this
// file stays light and orchestrator.ts can import it without an import cycle.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { BROWSER_TOOL_DESCRIPTIONS, BROWSER_TOOL_NAMES, BROWSER_TOOL_SHAPES, type BrowserToolName } from './browserToolCore'
import { notePageReading } from './moneyGuard'

export type BrowserToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }
type Run = (project: Project, name: BrowserToolName, args: unknown, signal?: AbortSignal) => Promise<BrowserToolResult>

let run: Run | null = null
export function setBrowserToolRunner(fn: Run): void {
  run = fn
}

const TITLES: Record<BrowserToolName, string> = {
  browser_page: 'Read the Browser tab page',
  browser_logs: 'Browser tab console and network',
  browser_act: 'Act on the Browser tab page',
  browser_eval: 'Run script in the Browser tab page',
  browser_emulate: 'Browser tab screen size',
  browser_monitor: 'Browser tab Monitor'
}

export function browserTools(project: Project): SdkMcpToolDefinition<any>[] {
  return BROWSER_TOOL_NAMES.map((name) =>
    tool(
      name,
      BROWSER_TOOL_DESCRIPTIONS[name],
      BROWSER_TOOL_SHAPES[name] as any,
      async (args: unknown, extra: any) => {
        if (!run) return { content: [{ type: 'text' as const, text: 'The Browser tab tools aren’t available right now. Carry on without them.' }], isError: true }
        try {
          const result = await run(project, name, args, extra?.signal)
          // CEO mode's money block reads a later click by ref as the words on that element (moneyGuard.ts, M4).
          if (name === 'browser_page') for (const c of result?.content ?? []) if (c.type === 'text') notePageReading(`browser:${project.id}`, c.text)
          return result as any
        } catch (e) {
          return { content: [{ type: 'text' as const, text: (e as Error)?.message || 'The browser tool failed.' }], isError: true }
        }
      },
      { annotations: { title: TITLES[name], readOnlyHint: name === 'browser_page' || name === 'browser_logs' } }
    )
  )
}

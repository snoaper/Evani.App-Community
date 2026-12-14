// The `desktop` MCP server Evani.App gives a project's Claude sessions when
// desktop control is on ("Desktop apps" on in Settings and Cua Driver
// set up; it doesn't depend on the Chrome switch). Its workers inherit it. What the
// tools do lives in desktopControl.ts (which registers itself here) and
// desktopControlCore.ts; this file stays light so orchestrator.ts can import
// it without pulling in Electron-heavy modules.
//
// Why Evani.App's own server instead of registering `cua-driver mcp` directly:
// every call goes through Evani.App's approvals, refusals, one-at-a-time lock,
// Stop and log, several actions run per call (stop at the first failure), and
// the driver's foreground and whole-screen tools are never exposed.
// These tools are not in allowedTools: Claude Code's own permission prompts
// and the user's chosen protection level (Settings) still apply to each call.

import { createSdkMcpServer, tool, type McpServerConfig, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { lenientDefinition } from '../shared/lenientToolInput'
import { desktopNoteText } from '../shared/bible/safety' // words: the Evani Bible

export const DESKTOP_SERVER = 'desktop'
export const DESKTOP_TOOL_PREFIX = `mcp__${DESKTOP_SERVER}__`

type Result = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

export interface DesktopHandlers {
  ready(): boolean // set up and switched on in Settings
  call(project: Project, name: string, args: any, extra: unknown): Promise<Result>
  release?(projectId: string, runId: string): void
}

let handlers: DesktopHandlers | null = null
export function setDesktopHandlers(h: DesktopHandlers): void {
  handlers = h
}

export const desktopReady = (): boolean => !!handlers?.ready()
export const releaseDesktopRun = (projectId: string, runId: string): void => handlers?.release?.(projectId, runId)

const windowArgs = {
  window_id: z.number().int().describe('The window_id from the windows tool'),
  pid: z.number().int().optional().describe('The pid from the windows tool (optional check)')
}

const STEP_ACTIONS = ['click', 'double_click', 'right_click', 'type', 'type_chars', 'key', 'hotkey', 'set_value', 'scroll', 'drag', 'wait'] as const

const stepShape = z.object({
  action: z.enum(STEP_ACTIONS),
  element: z.number().int().optional().describe('Row number [N] from the latest read of this window'),
  text: z.string().optional().describe('type / type_chars: the text'),
  key: z.string().optional().describe('key: e.g. "Enter", "Tab", "Escape", "F5", "a"'),
  modifiers: z.array(z.string()).optional().describe('key: e.g. ["ctrl"]'),
  keys: z.array(z.string()).optional().describe('hotkey: e.g. ["ctrl","s"]'),
  value: z.string().optional().describe('set_value: the new value (sets an edit box or slider directly)'),
  x: z.number().optional().describe('click / scroll without an element: window pixels from the latest screenshot'),
  y: z.number().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  count: z.number().int().min(1).max(3).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('scroll'),
  amount: z.number().int().optional().describe('scroll: how many notches'),
  from_x: z.number().optional().describe('drag (window pixels)'),
  from_y: z.number().optional(),
  to_x: z.number().optional(),
  to_y: z.number().optional(),
  duration_ms: z.number().int().min(50).max(1500).optional().describe('drag duration, 50–1500 ms (default 500 for approved foreground drag)'),
  ms: z.number().int().optional().describe('wait: milliseconds (at most 3000)'),
  foreground: z.boolean().optional().describe('Keyboard escalation, or one left-button drag after background input cannot work. Drag requires a fresh desktop look with pointer:true and a separate per-window mouse permission card; maximum 1.5 seconds.')
})

export function desktopTools(project: Project): SdkMcpToolDefinition<any>[] {
  const run = (name: string) => async (args: any, extra: unknown) => {
    if (!handlers) return { content: [{ type: 'text' as const, text: 'Desktop control is not available right now.' }], isError: true }
    const meta = extra as { _meta?: Record<string, unknown>; signal?: AbortSignal }
    const runId = meta?._meta?.['evani/codexRun']
    // Only Codex adds this metadata. Claude's existing lifecycle stays unchanged.
    const cancel = () => { if (typeof runId === 'string') releaseDesktopRun(project.id, runId) }
    if (typeof runId === 'string' && meta.signal?.aborted) return { content: [{ type: 'text' as const, text: 'This desktop call was cancelled.' }], isError: true }
    if (typeof runId === 'string') meta.signal?.addEventListener('abort', cancel, { once: true })
    try {
      return await handlers.call(project, name, args, extra)
    } finally {
      meta?.signal?.removeEventListener('abort', cancel)
    }
  }
  return [
    tool(
      'windows',
      'List the on-screen desktop app windows, front first, with each window_id and pid and whether Claude may use it ("approved", "asks the user first", or "off limits" and why). Start here. Desktop control is for desktop apps only: use the Browser tab or Chrome tools for web pages and the shell for commands.',
      {},
      run('windows')
    ),
    tool(
      'open',
      'Open a desktop app by name, e.g. "Notepad", "Calculator", "Paint". It opens in the background without taking the user\'s focus. The user approves it first. Returns its pid and windows.',
      { app: z.string().min(1).max(200).describe('The app\'s name as in the Start menu') },
      run('open')
    ),
    tool(
      'read',
      'Read one window\'s UI as a numbered tree: rows like `[12] Button "Save"`. Use those numbers as `element` in act. This is the fast, accurate way to see a window: read the tree first and ask for a screenshot only when the tree is not enough (canvas, images, games). After acting, read with changes_only:true to see just what changed. The first use of each app asks the user.',
      {
        ...windowArgs,
        query: z.string().optional().describe('Only rows matching this text (with their parents), for big windows'),
        changes_only: z.boolean().optional().describe('Only what changed since your last read of this window'),
        screenshot: z.boolean().optional().describe('Also a screenshot (at most 1280 px); only when needed'),
        max_elements: z.number().int().optional().describe('More rows for big windows (default 250)')
      },
      run('read')
    ),
    tool(
      'look',
      'A screenshot of one window (long edge at most 1280 px), or a zoomed region of it. Only when the tree from read cannot tell you what you need: screenshots are slow and large.',
      {
        ...windowArgs,
        pointer: z.boolean().optional().describe('Prepare a native mapped screenshot for one separately approved foreground left drag. Does not move the cursor. Use only when background drawing cannot work; do not combine with zoom.'),
        zoom: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe('A region in window pixels to zoom into')
      },
      run('look')
    ),
    tool(
      'act',
      'Do several steps in one window in one call, in order; it stops at the first step that fails and says which ones did not run. Steps default to background input: the user keeps their mouse, keyboard and focus. Prefer elements (row numbers from read) over pixels. Actions: click, double_click, right_click, type (text into the element, or the focused box), type_chars (slower, one key at a time, for apps that ignore type), key (one key with optional modifiers), hotkey (keys together), set_value (set an edit box or slider directly), scroll, drag (window pixels), wait. If a step says "needs foreground", retry only that step with foreground:true (keyboard steps only): the user is asked once to let that app come to the front; keyboard permission never authorizes pointer movement. If background drawing cannot work, a drag with foreground:true can request a separate one-gesture mouse permission for that window after a fresh desktop look with pointer:true. Only a left drag lasting at most 1.5 seconds is supported; physical input or Stop cancels and releases it. By default it ends with a changes-only read (observe:false to skip). A background drag stops the batch with an unverified-effect report and a fresh screenshot: inspect the result before continuing, never repeat blindly or claim a successful drawing from dispatch alone. Passwords, terminals, administrator windows and Evani.App itself are refused.',
      {
        ...windowArgs,
        steps: z.array(stepShape).min(1).max(25),
        observe: z.boolean().optional().describe('Read what changed after the steps (default true)')
      },
      run('act')
    )
  ]
}

// The project's `desktop` server, or nothing when desktop control isn't set up and switched on
// (Settings › Computer & browser › Desktop apps). It doesn't depend on the Chrome switch.
export function desktopMcpServers(project: Project): Record<string, McpServerConfig> {
  if (!desktopReady()) return {}
  return { [DESKTOP_SERVER]: createSdkMcpServer({ name: DESKTOP_SERVER, version: '1.0.0', tools: desktopTools(project).map(lenientDefinition) }) }
}

// For the orchestrator's and workers' prompts.
export function desktopPromptNote(who: 'orchestrator' | 'worker'): string {
  if (!desktopReady()) return ''
  return desktopNoteText(who)
}

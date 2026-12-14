// The custom tab tools (custom_tab_guide, _create, _list, _check, _update, _remove, and for using a
// tab's actions and reads _actions, _read, _call: customTabActionsCore.ts) for each
// project's in-process `vibedeck` MCP server (orchestrator.ts); its workers inherit them.
// What they do lives in customTabs.ts (the wiring) and customTabsCore.ts (the rules), which
// register here (setCustomTabDesk); this file stays light so orchestrator.ts and tabAccess.ts
// can import it without pulling in the chat or Electron (import cycles), like modelProviderTool.ts.
// The tools write only inside Evani.App's custom-tabs/<id>/ folder, never data/ or tab.json
// directly; remove asks the user on a card first. Docs: docs/custom-tabs.md.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import type { TabEntry } from '../shared/projectTabs'
import { CUSTOM_TAB_TOOL_NAMES } from '../shared/customTabs'
import { customTabImportTools } from './customTabImportTool'
import { ACTIONS_TOOL_DESCRIPTION, CALL_TOOL_DESCRIPTION, READ_TOOL_DESCRIPTION, TOOL_ARG_WORDS as W } from '../shared/customTabActions'
import { CUSTOM_TAB_WHAT } from '../shared/bible/tools' // words: the Evani Bible

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface CustomTabDesk {
  guide(): ToolResult
  create(projectId: string, args: unknown): Promise<ToolResult>
  list(): ToolResult
  check(args: unknown): ToolResult
  update(projectId: string, args: unknown): Promise<ToolResult>
  remove(projectId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  // The custom tabs for the tab registry (src/shared/projectTabs.ts): valid ones only.
  entries(): TabEntry[]
  // Agents using a tab's actions and reads (customTabActionsCore.ts). `extra`: the tool call's extra
  // (its tool use id says which agent called).
  agents?: CustomTabAgentDesk
}

export interface CustomTabAgentDesk {
  actions(projectId: string, args: unknown, extra?: unknown): ToolResult | Promise<ToolResult>
  read(projectId: string, args: unknown, extra?: unknown, signal?: AbortSignal): Promise<ToolResult>
  call(projectId: string, args: unknown, extra?: unknown, signal?: AbortSignal): Promise<ToolResult>
}

let desk: CustomTabDesk | null = null

export function setCustomTabDesk(d: CustomTabDesk | null): void {
  desk = d
}

// The custom tabs on the bar, for the tab registry in the main process (tabAccess.ts).
export function customTabEntries(): TabEntry[] {
  try {
    return desk?.entries() ?? []
  } catch {
    return []
  }
}

const GUIDE_DESCRIPTION =
  `The short guide to custom tabs (${CUSTOM_TAB_WHAT}): the bridge API for this version (window.evani), the rules of the sandboxed frame, the Evani tools a tab may ask for, and a manifest example. Call it before custom_tab_create or custom_tab_update.`
const CREATE_DESCRIPTION =
  'Make a new custom tab: pass its manifest (tab.json as an object: id, name, version, apiVersion, entry, optional description and icon, permissions {tools, network}) and its files ([{path, content}], e.g. index.html, app.js, style.css). ' +
  'It is checked fully first (manifest, paths, sizes), then written only into Evani.App’s own custom-tabs/<id>/ folder (never the project). The tab shows in every project’s tab bar; the user allows its tools and network on the tab itself.'
const LIST_DESCRIPTION = 'List the user’s custom tabs: id, name, version, apiVersion, state (Ready, Needs update, Needs checking, Can’t load) with the reason, and whether the user has allowed what it asks for.'
const CHECK_DESCRIPTION =
  'Check one custom tab: its state and reason, its manifest, its files, and common mistakes in its page (inline scripts, type="module", scripts from the web). Use it when a tab shows "Needs update", "Needs checking" or "Can’t load", then fix it with custom_tab_update.'
const UPDATE_DESCRIPTION =
  'Change a custom tab: a new manifest (same id), files to write ([{path, content}]) and paths to delete (remove). Never touches its data/ folder (the tab’s own storage). Changing what it asks for (permissions) makes the user allow it again.'
const REMOVE_DESCRIPTION = 'Delete a custom tab and its saved data. The user confirms on a card first.'

const fileShape = z.object({
  path: z.string().describe('Path inside the tab’s folder, with forward slashes, e.g. index.html or img/logo.png. Not tab.json, not data/.'),
  content: z.string().optional().describe('The file’s content: text, or base64 when encoding is "base64" (pictures, fonts). Leave it out when you give source.'),
  source: z.string().optional().describe('Instead of content: the full path of a file in this project (or a folder it may use), copied byte for byte (pictures in their original quality; same type as path, up to 2 MB).'),
  encoding: z.enum(['utf8', 'base64']).optional().describe('Default utf8.')
})

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Custom tabs aren’t available right now.' }], isError: true }
const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}
const failed = (e: unknown): ToolResult => ({ content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true })

async function run(fn: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  if (!desk) return unavailable
  try {
    return await fn()
  } catch (e) {
    return failed(e)
  }
}

export function customTabTools(project: Project): SdkMcpToolDefinition<any>[] {
  const n = CUSTOM_TAB_TOOL_NAMES
  return [
    ...customTabImportTools(project),
    tool(n.guide, GUIDE_DESCRIPTION, {}, async () => run(() => desk!.guide())),
    tool(
      n.create,
      CREATE_DESCRIPTION,
      {
        manifest: z.record(z.string(), z.unknown()).describe('The manifest (tab.json) as an object; custom_tab_guide has an example.'),
        files: z.array(fileShape).describe('The tab’s files; must include the page named in entry.'),
        name: z.string().optional().describe('The name on the tab, when different from manifest.name.')
      },
      async (args) => run(() => desk!.create(project.id, args))
    ),
    tool(n.list, LIST_DESCRIPTION, {}, async () => run(() => desk!.list())),
    tool(n.check, CHECK_DESCRIPTION, { id: z.string().describe('The tab’s id, as custom_tab_list shows it') }, async (args) => run(() => desk!.check(args))),
    tool(
      n.update,
      UPDATE_DESCRIPTION,
      {
        id: z.string().describe('The tab’s id'),
        manifest: z.record(z.string(), z.unknown()).optional().describe('A new manifest (its id must stay the same)'),
        files: z.array(fileShape).optional().describe('Files to write (new or replaced)'),
        remove: z.array(z.string()).optional().describe('Paths of files to delete')
      },
      async (args) => run(() => desk!.update(project.id, args))
    ),
    tool(n.remove, REMOVE_DESCRIPTION, { id: z.string().describe('The tab’s id') }, async (args, extra) => run(() => desk!.remove(project.id, args, signalOf(extra)))),
    tool(
      n.actions,
      ACTIONS_TOOL_DESCRIPTION,
      { tab: z.string().optional().describe(W.only) },
      async (args, extra) => run(() => (desk!.agents ? desk!.agents.actions(project.id, args, extra) : unavailable)),
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      n.read,
      READ_TOOL_DESCRIPTION,
      { tab: z.string().describe(W.tab), name: z.string().describe(W.name), arguments: z.record(z.string(), z.unknown()).optional().describe(W.arguments), offset: z.number().int().min(0).optional().describe(W.offset) },
      async (args, extra) => run(() => (desk!.agents ? desk!.agents.read(project.id, args, extra, signalOf(extra)) : unavailable))
    ),
    tool(
      n.call,
      CALL_TOOL_DESCRIPTION,
      { tab: z.string().describe(W.tab), action: z.string().describe(W.action), arguments: z.record(z.string(), z.unknown()).optional().describe(W.arguments), offset: z.number().int().min(0).optional().describe(W.offset) },
      async (args, extra) => run(() => (desk!.agents ? desk!.agents.call(project.id, args, extra, signalOf(extra)) : unavailable))
    )
  ]
}

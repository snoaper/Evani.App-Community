// What "/" in a message box lists (src/shared/slashPicker.ts): read from the same two views the MCP & plugins tab draws
// (mcpSharedView and pluginsView), so the picker and the tab can never disagree and there is no second copy of the list.
// Read fresh on every ask: a server or plugin added, switched off or removed in the tab shows up (or goes) at once.
// Also the leading-tag shield chat.ts uses, so a message that starts with "/gmail" reaches the agent as words.

import type { Project } from '../shared/types'
import { shieldSlashTag, slashItemsFrom, type SlashRegistry } from '../shared/slashPicker'
import { mcpSharedView } from './mcpShared'
import { pluginTags } from './plugins'

// Never throws: a problem reading one list leaves it empty, and the other (and the commands) still show.
export function slashRegistryFor(projectId: string, commands: readonly string[] = []): SlashRegistry {
  let mcp: SlashRegistry['mcp'] = []
  let plugins: SlashRegistry['plugins'] = []
  try {
    mcp = mcpSharedView(projectId).entries.map((e) => ({ name: e.name, source: e.source, onHere: e.onHere }))
  } catch {
    // Not a project (the assistant, a web chat), or the config can't be read.
  }
  try {
    plugins = pluginTags(projectId)
  } catch {
    // Same.
  }
  return { mcp, plugins, commands: [...commands] }
}

// The message with a short bracketed line in front when it STARTS with the tag of an MCP server or plugin (Claude Code would read a
// leading "/" as a command line). Any other message is returned as it was; never throws.
export function shieldLeadingSlashTag(project: Project, text: string, commands: readonly string[] = []): string {
  if (!/^\s*\//.test(text)) return text
  try {
    return shieldSlashTag(text, slashItemsFrom(slashRegistryFor(project.id)), commands)
  } catch {
    return text
  }
}

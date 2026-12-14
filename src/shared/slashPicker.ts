// "/" in any message box: type / at the start of the box or after a space and the MCP servers and plugins that are
// switched on in the MCP & plugins tab come up in a list above the box (with Claude Code's own slash commands
// beside them); keep typing to narrow it; Up/Down, Enter or Tab, or a click, picks one; Esc closes it.
// A pick stays as plain, editable text ("/name") in the box. The agent reads a "/name" tag as "use that MCP server or
// plugin" (SLASH_TAG_NOTE, in every agent's brief). Nothing here gives anything access: it only writes a name.
//
//   slashTrigger(text, caret)            the "/query" being typed at the caret, or null (not at a word start: a URL or a/b path)
//   slashItemsFrom(registry)             the list: what the tab shows as on (MCP servers, plugins), then the commands
//   filterSlashItems(items, query)       the items that match, best first
//   insertSlash(text, trigger, tag)      the text and caret after picking one
//   shieldSlashTag(text, items, cmds)    a message that STARTS with a tag (not a real command): Claude Code would read it as a command line, so a short bracketed line goes in front
//
// Pure, so tests/slashPicker.test.mjs can run it. The list comes from the same two views the tab draws
// (main/mcpShared.ts mcpSharedView, main/plugins.ts pluginsView) through main/slashRegistry.ts: there is no second copy.

export type SlashKind = 'mcp' | 'plugin' | 'command'

export interface SlashTrigger {
  start: number // where the / is
  end: number // the caret: where the typed query ends
  query: string // what was typed after the /
}

export interface SlashItem {
  kind: SlashKind
  name: string // as the tab names it ("claude.ai Gmail")
  tag: string // what is written after the / (no spaces: "claude.ai-Gmail")
  description: string // one plain line
}

// What the window asks main for: only the fields the list needs.
export interface SlashRegistry {
  mcp: { name: string; source: string; onHere: boolean }[]
  plugins: { name: string; description?: string; source: string; installed: boolean; onHere: boolean }[]
  commands: string[] // Claude Code's slash commands for this project (names without the "/"), when its chat has started
}

export const EMPTY_SLASH_REGISTRY: SlashRegistry = { mcp: [], plugins: [], commands: [] }

export const MAX_SLASH_QUERY = 60
export const MAX_SLASH_ROWS = 40
export const SLASH_KIND_LABEL: Record<SlashKind, string> = { mcp: 'MCP', plugin: 'Plugin', command: 'Command' }

// A tag starts at the very start, or after a space or a new line: never inside a word, a URL or a path.
const isGap = (c: string | undefined): boolean => c === undefined || /\s/.test(c)

export function slashTrigger(text: string, caret: number): SlashTrigger | null {
  const end = Math.max(0, Math.min(caret, text.length))
  const lineStart = text.lastIndexOf('\n', end - 1) + 1
  const at = text.lastIndexOf('/', end - 1)
  if (at < lineStart || at < 0) return null
  if (!isGap(text[at - 1])) return null
  const query = text.slice(at + 1, end)
  if (query.length > MAX_SLASH_QUERY || /\s/.test(query)) return null
  return { start: at, end, query }
}

const one = (s: unknown): string => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// One word for the box: spaces become "-" ("claude.ai Gmail" -> "claude.ai-Gmail").
export const slashTag = (name: string): string => one(name).replace(/\s+/g, '-').replace(/\//g, '-')

// The list: exactly what the MCP & plugins tab shows as on in this project (a server's switch on; a plugin installed and switched
// on), then Claude Code's own commands. Off, removed and uninstalled ones are not here. Each name once per kind.
export function slashItemsFrom(reg: SlashRegistry): SlashItem[] {
  const out: SlashItem[] = []
  const seen = new Set<string>()
  const add = (item: SlashItem) => {
    const key = `${item.kind}:${item.tag.toLowerCase()}`
    if (!item.tag || seen.has(key)) return
    seen.add(key)
    out.push(item)
  }
  for (const m of reg.mcp) if (m.onHere) add({ kind: 'mcp', name: one(m.name), tag: slashTag(m.name), description: clip(one(m.source) || 'MCP server', 110) })
  for (const p of reg.plugins) if (p.installed && p.onHere) add({ kind: 'plugin', name: one(p.name), tag: slashTag(p.name), description: clip(one(p.description) || one(p.source) || 'Plugin', 110) })
  for (const c of reg.commands) {
    const name = one(c)
    if (name) add({ kind: 'command', name, tag: slashTag(name), description: 'Claude Code command' })
  }
  return out
}

const fold = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ')

// Case-insensitive. A tag or name that starts with what was typed first, then one with a word that starts with it, then one
// that contains it; each group keeps the list's order (MCP, plugins, commands).
export function filterSlashItems(items: readonly SlashItem[], query: string, max = MAX_SLASH_ROWS): SlashItem[] {
  const q = fold(query).trim()
  if (!q) return items.slice(0, max)
  const rank = (it: SlashItem): number => {
    const t = fold(it.tag)
    const n = fold(it.name)
    if (t.startsWith(q) || n.startsWith(q)) return 0
    const starts = (s: string) => s.split(/[\s\-_.:]+/).some((w) => w.startsWith(q))
    if (starts(t) || starts(n)) return 1
    if (t.includes(q) || n.includes(q)) return 2
    return 3
  }
  return items
    .map((it, i) => ({ it, i, r: rank(it) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, max)
    .map((x) => x.it)
}

// Picking one: the typed "/que" becomes "/tag " and the caret goes after the space.
export function insertSlash(text: string, trigger: SlashTrigger, tag: string): { text: string; caret: number } {
  const clean = tag.replace(/\s+/g, '-')
  const after = text.slice(trigger.end)
  // A space already follows the caret: use it rather than leave two.
  const space = /^[ \t]/.test(after) ? '' : ' '
  const inserted = `/${clean}${space}`
  return { text: text.slice(0, trigger.start) + inserted + after, caret: trigger.start + inserted.length + (space ? 0 : 1) }
}

// ---- What the agent gets ----

// In the brief of the orchestrator, every worker and web chat (orchestrator.ts, webChats.ts).
import { SLASH_TAG_NOTE } from './bible/tools' // words: the Evani Bible
export { SLASH_TAG_NOTE }

const KIND_WORDS: Record<SlashKind, string> = { mcp: 'MCP server', plugin: 'plugin', command: 'command' }

// A message that starts with "/tag" goes to Claude Code, which reads a leading "/" as a command line ("Unknown skill"). A tag that
// names an MCP server or plugin (and is not one of Claude Code's own commands) gets one bracketed line in front, so the words
// reach the agent as words. Anything else, and every message that does not start with a tag, is returned as it was.
export function shieldSlashTag(text: string, items: readonly SlashItem[], commands: readonly string[] = []): string {
  const m = /^\s*\/([^\s/]+)/.exec(text)
  if (!m) return text
  const tag = m[1].toLowerCase()
  if (commands.some((c) => c.toLowerCase() === tag)) return text
  const hit = items.find((it) => it.kind !== 'command' && it.tag.toLowerCase() === tag)
  if (!hit) return text
  return `[Tag: "/${hit.tag}" names the ${KIND_WORDS[hit.kind]} "${hit.name}" from the MCP & plugins tab.]\n${text.replace(/^\s+/, '')}`
}

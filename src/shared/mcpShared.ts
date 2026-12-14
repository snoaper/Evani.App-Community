// MCP servers and plugins are installed once and shared by every project; each
// project's MCP & plugins tab shows which are on there, which it has used, and
// whether they connect. Pure types and plain words: the window, the main process
// and the tests load this file directly. The logic is in src/main/mcpSharedCore.ts.
//
// Where each MCP server comes from (Claude Code's own scopes):
//   user        Claude Code's "user" config: every project already loads it.
//   local       added in one project folder (Claude Code's "local" scope). Evani.App
//               shares it with the other projects by passing it to their chats,
//               unless its settings hold a key or a path inside its project; then
//               it stays "Only for this project".
//   project     the project's own .mcp.json (it travels with that repo): only there.
//   claude.ai   a claude.ai connector (Gmail, Calendar, Drive): on the whole account.
//   built-in    Evani.App's own (vibedeck, x-share, desktop): always on.

export type McpOrigin = 'user' | 'local' | 'project' | 'claude.ai' | 'built-in'

export interface SharedMcpEntry {
  name: string
  origin: McpOrigin
  source: string // plain words: where it comes from
  target: string // the command or address, secrets hidden
  onHere: boolean // on in this project: its tools can be used, and its sessions start it
  startNote?: string // why it is on or off here when this project never switched it (plain words)
  canSwitch: boolean // the per-project switch works for it
  onlyHere: boolean // "Only for this project"
  onlyReason?: string // why it isn't shared
  usedAt: number | null // when this project last used one of its tools
  status?: string // connection, when known (e.g. "✓ Connected")
  statusFrom?: 'check' | 'last-chat'
  uninstall?: 'all' | 'here' // what removing it does: every project, or this project only
  uninstallNote?: string // why it can't be removed here
  // A server reached by address (it can sign in through the browser): where it is signed in, per usage account
  // (TOOL-37, src/main/mcpSignInCore.ts). Unset for servers that run a program, claude.ai connectors and built-ins.
  accounts?: McpAccountSignIn[]
  needsSignIn?: string // "Needs sign-in on Account 2 and Account 3", when any needs it
}

// One usage account's sign-in for one MCP server (TOOL-37): from Claude Code's "needs sign-in" marks in that
// account's folder (names and times only) and Evani.App's record of the sign-ins it ran. Never a token.
export type McpSignInState = 'needs-sign-in' | 'signed-in' | 'not-tried'
export interface McpAccountSignIn {
  id: string
  label: string
  state: McpSignInState
  since?: number // when it was marked, or signed in
  signingIn?: boolean // a sign-in is running there now
}

export const SIGN_IN_STATE_WORDS: Record<McpSignInState, string> = {
  'needs-sign-in': 'Needs sign-in',
  'signed-in': 'Signed in',
  'not-tried': 'Not used there yet'
}

export interface McpSignInResult {
  results: { account: string; label: string; ok: boolean; why?: string }[]
  view: SharedMcpView
}

export interface SharedMcpView {
  projectId: string
  entries: SharedMcpEntry[]
  accountCount?: number // usage accounts with a Claude Code folder of their own (per-account sign-in shows when 2 or more)
}

// Evani.App's own record (userData/mcp-shared.json): which projects switched a server
// off, or on. The servers' settings (and any keys) stay in Claude Code's config; Evani.App
// never copies them.
// A session starts only the servers that are on in its project (see REPO-18; mcpSharedCore.ts startsHere decides).
export interface McpSharedFile {
  version: 1
  off: Record<string, string[]> // server name -> projects it's off in
  on?: Record<string, string[]> // server name -> projects that switched it on themselves
  here?: Record<string, string[]> // server name -> projects it was added in for that project only (mcp_add, TOOL-27): never shared
}

export const ADDED_FOR_HERE = 'It was added for this project only'

export const RECENT_USE_DAYS = 14

export const START_USED = 'Starts here: this project used it lately'
export const START_NAMED = 'Starts here: this project’s instructions or files name it'
export const START_UNUSED = 'Doesn’t start here, as this project doesn’t use it; switch it on to use it'

// How Claude Code names a server inside tool names: mcp__<name>__<tool>, where
// anything but letters, digits, _ and - becomes _ ("claude.ai Gmail" -> claude_ai_Gmail).
export const mcpToolName = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, '_')

export const BUILT_IN_MCP = ['vibedeck', 'x-share', 'desktop', 'tess']

// "Used here today", "Used here 3 days ago", "Not used here yet".
export function usedLabel(usedAt: number | null | undefined, now = Date.now()): string {
  if (!usedAt) return 'Not used here yet'
  const day = (t: number) => {
    const d = new Date(t)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const days = Math.round((day(now) - day(usedAt)) / 86_400_000)
  if (days <= 0) return 'Used here today'
  if (days === 1) return 'Used here yesterday'
  return `Used here ${days} days ago`
}

export const ON_HERE = 'On in this project'
export const OFF_HERE = 'Off in this project'
export const ONLY_HERE = 'Only for this project'

// The light end of the MCP sign-in (TOOL-37): placement (claudePlacement.ts), the worker start (workerAccount.ts)
// and mcp_add (mcpAdd.ts) reach mcpSignIn.ts through here, so they don't import the chat or accounts (import
// cycles). mcpSignIn.ts registers both at start-up; until then nothing changes (no avoid list, no card).

export interface McpAvoid {
  strict: string[] // accounts to keep the job off while some account is known signed in for all its servers
  loose: string[] // accounts where one of its servers is marked "needs sign-in"
  allNeed: string[] // its servers that need signing in on every account
}

interface Placement {
  needed(projectId: string, prompt: string): string[]
  avoid(projectId: string, servers: readonly string[]): McpAvoid
}
type Desk = { raise: (projectId: string, server: string, o?: { accounts?: readonly string[]; asker?: string; agentId?: string }) => { ok: boolean; text: string } }

let placement: Placement | null = null
let desk: Desk | null = null

export function setMcpPlacement(p: Placement | null): void {
  placement = p
}
export function setMcpSignInDesk(d: Desk | null): void {
  desk = d
}

// The remote MCP servers a worker's brief names (empty: placement as before). Never throws.
export function mcpNeededBy(projectId: string, prompt: string | null | undefined): string[] {
  try {
    return placement && prompt ? placement.needed(projectId, prompt) : []
  } catch {
    return []
  }
}

// Where a job that needs these servers shouldn't start (mcpSignInCore.ts mcpPlacementAvoid). Never throws.
export function mcpAvoidFor(projectId: string, servers: readonly string[] | undefined): McpAvoid | null {
  try {
    return placement && servers?.length ? placement.avoid(projectId, servers) : null
  } catch {
    return null
  }
}

export function raiseMcpSignIn(projectId: string, server: string, o?: { accounts?: readonly string[]; asker?: string; agentId?: string }): { ok: boolean; text: string } {
  if (!desk) return { ok: false, text: 'Signing MCP servers in isn’t available right now.' }
  return desk.raise(projectId, server, o)
}

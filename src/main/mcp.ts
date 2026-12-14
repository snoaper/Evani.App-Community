// MCP servers, read and changed only through `claude mcp ...`.
// Claude Code's own config is the single source of truth; nothing is stored here.

import type { McpAddInput, McpServer } from '../shared/types'
import { runClaude } from './claude'
import { createKeyedLimiter } from './mcpQueueCore'
import { plainMcpError } from './mcpFixCore'
import { mcpAddArgs } from './mcpArgsCore'

// `claude mcp list` prints one server per line, e.g.
//   github: npx -y @modelcontextprotocol/server-github - ✓ Connected
//   sentry: https://mcp.sentry.dev/mcp (HTTP) - ✗ Failed to connect
// (On Windows the symbols are √ and ×.)
export async function listMcp(cwd: string): Promise<McpServer[]> {
  const out = await runClaude(['mcp', 'list'], cwd).catch((e: unknown) => { throw plainMcpError(e) })
  const servers: McpServer[] = []
  for (const line of out.split(/\r?\n/)) {
    const match = line.match(/^(.+?): (.*) - ([✓✔√✗✘×⏸⚠!].*)$/u)
    if (match) servers.push({ name: match[1], target: match[2], status: match[3] })
  }
  return servers
}

// Each `claude mcp get` starts the MCP servers it checks, and the MCP panel asks
// for every server at once: at most two run at a time, and the same server in
// the same folder asked for again meanwhile shares the answer on its way.
const scopeQueue = createKeyedLimiter(2)

// The scope isn't in `claude mcp list`, so ask `claude mcp get <name>` and read
// its "Scope: User config (...)" line. Returns user, local, project, claude.ai, ...
export function getMcpScope(cwd: string, name: string): Promise<string> {
  return scopeQueue.run(`${cwd}\n${name}`, async () => {
    const out = await runClaude(['mcp', 'get', name], cwd)
    const match = out.match(/Scope:\s*(\S+)/)
    return match ? match[1].toLowerCase() : 'unknown'
  })
}

export async function addMcp(cwd: string, input: McpAddInput): Promise<string> {
  return runClaude(mcpAddArgs(input), cwd)
}

// mcp_add (mcpAdd.ts): a `claude mcp add` already built by mcpAddCore.ts claudeAddArgs (it may hold a key's value).
export async function addMcpArgs(cwd: string, args: string[]): Promise<string> {
  if (args[0] !== 'mcp' || args[1] !== 'add') throw new Error('Only `claude mcp add` runs here.')
  return runClaude(args, cwd)
}

// Put a server back exactly as it was (its Claude Code config entry), e.g. after a replace that failed.
export async function addMcpJson(cwd: string, name: string, scope: 'user' | 'local' | 'project', config: unknown): Promise<string> {
  return runClaude(['mcp', 'add-json', '--scope', scope, name, JSON.stringify(config)], cwd)
}

export async function removeMcp(cwd: string, name: string, scope: string): Promise<string> {
  return runClaude(['mcp', 'remove', name, '--scope', scope], cwd)
}

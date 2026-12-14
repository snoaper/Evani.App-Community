// The arguments `claude mcp add` gets for a server (mcp.ts addMcp, the MCP & plugins tab's add and
// an "Add to Evani.App" link's, mcpInstallDesk.ts). Pure, so tests and the link check run the very
// same arguments (tests/mcpInstallLink.test.mjs, scripts/mcp-install-link-check.mjs).

import type { McpAddInput } from '../shared/types'

export function mcpAddArgs(input: McpAddInput): string[] {
  const args = ['mcp', 'add', '--scope', input.scope, '--transport', input.transport, input.name.trim()]
  for (const line of lines(input.env)) args.push('-e', line)
  for (const line of lines(input.headers)) args.push('-H', line)
  // Everything after "--" is the command (or URL) and its arguments.
  args.push('--', input.commandOrUrl.trim(), ...(input.argv ? input.argv.map(String) : splitArgs(input.args)))
  return args
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

// Split `a "b c" d` into ["a", "b c", "d"].
function splitArgs(text: string): string[] {
  const parts = text.match(/"[^"]*"|'[^']*'|\S+/g) || []
  return parts.map((p) => p.replace(/^(["'])(.*)\1$/, '$2'))
}

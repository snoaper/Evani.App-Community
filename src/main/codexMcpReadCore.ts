import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { connectorReadListed } from '../shared/ceoOutward'
import { spendVerdict } from '../shared/moneyGuard'
import { ownerStepVerdict } from '../shared/ownerSteps'
import type { projectMcpServers } from './mcpSharedCore'
import type { VerifiedToolRead } from './permissionRegisterCore'

const address = 'https://chimpvibe.dev/mcp'
export const chimpVibeAction = (tool: string) => /^mcp__chimpvibe__(\w+)$/.exec(tool)?.[1]
const accountRead = (action: string) => action === 'chimpvibe_draft_status' || action === 'chimpvibe_my_submissions'
const emptyHeaders = (value: unknown) => value === undefined || isDeepStrictEqual(value, {})
export const officialChimpVibe = (config: Record<string, unknown> | undefined): boolean =>
  config?.type === 'http' && config.url === address && emptyHeaders(config.headers)
type Servers = ReturnType<typeof projectMcpServers>
type Registration = { url: string; at: number }

// Codex keeps native transports ahead of project settings. A matching name (even in
// the managed registry) cannot vouch for the address the worker actually uses.
export function readBinding(servers: Servers, rows: readonly any[], registration: Registration | undefined, home: string, action: string): string | null {
  const project = servers.enabled.chimpvibe
  if (!home || servers.disabled.includes('chimpvibe') || !officialChimpVibe(project)) return null
  const named = rows.filter(row => row?.name === 'chimpvibe')
  if (named.length > 1 || (registration && (!named.length || registration.url !== address))) return null
  const native = named[0]
  // Private reads need the account's own managed sign-in. A project URL alone
  // (or a native server using a shared sign-in store) cannot establish that.
  if (accountRead(action) && (!registration || !Number.isSafeInteger(registration.at) || registration.at <= 0)) return null
  if (native) {
    const transport = native.transport
    // The guide has no account-specific target. A canonical connection that
    // reports no OAuth can still be identified without borrowing a sign-in.
    const guideWithoutOAuth = action === 'chimpvibe_guide' &&
      (native.auth_status === 'not_logged_in' || native.auth_status === 'unsupported')
    if (transport?.type !== 'streamable_http' || transport.url !== address || (native.auth_status !== 'o_auth' && !guideWithoutOAuth) ||
        (!registration && native.enabled !== true) ||
        (native.enabled_tools != null && (!Array.isArray(native.enabled_tools) || !native.enabled_tools.includes(action))) ||
        (native.disabled_tools != null && (!Array.isArray(native.disabled_tools) || native.disabled_tools.includes(action))) ||
        transport.bearer_token_env_var != null || transport.http_headers_helper != null ||
        (transport.http_headers_helper_env_vars != null && (!Array.isArray(transport.http_headers_helper_env_vars) || transport.http_headers_helper_env_vars.length)) ||
        [transport.http_headers, transport.env_http_headers].some(v => v != null && !isDeepStrictEqual(v, {}))) return null
  }
  // Keep the account, registration and effective transport separate without storing paths or credentials.
  return createHash('sha256').update(JSON.stringify([home, address, registration, native ?? 'project'])).digest('hex')
}

// Claude supplies the source of the effective server in the permission request.
// The host resolves the matching configuration from the account it launched.
// Claude does not attest the connector's OAuth identity for private reads or
// the effective config for a folder-scoped server inside a worker's checkout.
export function claudeReadBinding(
  account: string, config: Record<string, unknown> | undefined,
  source: { name: string; source: string } | undefined, action: string
): string | null {
  if (!account || source?.name !== 'chimpvibe' || !['dynamic', 'user'].includes(source.source) ||
      !officialChimpVibe(config) || accountRead(action)) return null
  return createHash('sha256').update(JSON.stringify(['claude', account, address, source.source])).digest('hex')
}

// Only reviewed reads with a closed input shape. The general read list alone
// does not make an action eligible for a saved choice.
export function reviewedRequest(tool: string, input: Record<string, unknown>) {
  const action = chimpVibeAction(tool)
  if (!action || !connectorReadListed('chimpvibe', action) ||
      !input || Object.getPrototypeOf(input) !== Object.prototype || ownerStepVerdict(tool, input) || spendVerdict(tool, input)) return null
  const keys = Object.keys(input)
  let target = input
  let label: string
  if (action === 'chimpvibe_tree' || action === 'chimpvibe_maintainers') {
    const field = action === 'chimpvibe_tree' ? 'slug' : 'game'
    const game = input[field]
    if (keys.length !== 1 || keys[0] !== field || typeof game !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(game)) return null
    label = `Read the ${field === 'slug' ? 'revision history' : 'maintainer list'} for “${game}” on ChimpVibe`
  } else if (action === 'chimpvibe_draft_status') {
    const { draftId, includeBase } = input
    if (!Object.hasOwn(input, 'draftId') || typeof draftId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(draftId) ||
        keys.some(k => k !== 'draftId' && k !== 'includeBase') ||
        (Object.hasOwn(input, 'includeBase') && typeof includeBase !== 'boolean')) return null
    // Omitted and false both request ordinary status. Base information is a separate choice.
    target = { draftId, includeBase: includeBase === true }
    const draft = draftId.length > 24 ? `${draftId.slice(0, 8)}…${draftId.slice(-8)}` : draftId
    label = `Read the status${includeBase ? ' and base revision' : ''} of ChimpVibe draft “${draft}”`
  } else if (action === 'chimpvibe_my_submissions' && !keys.length) {
    label = 'List your ChimpVibe submissions and their status'
  } else if (action === 'chimpvibe_games' && !keys.length) label = 'List games on ChimpVibe'
  else if (action === 'chimpvibe_guide' && !keys.length) label = 'Read the ChimpVibe guide'
  else return null
  const toolLabel = `ChimpVibe · ${action.slice('chimpvibe_'.length).replace(/_/g, ' ')}`
  return { label, toolLabel, target }
}

export function readRequest(project: string, projectPath: string, binding: string, tool: string, input: Record<string, unknown>): VerifiedToolRead | null {
  const read = reviewedRequest(tool, input)
  if (!project || !projectPath || !binding || !read) return null
  return {
    project, projectPath, binding, tool, label: read.label, toolLabel: read.toolLabel,
    scope: createHash('sha256').update(JSON.stringify([projectPath, binding, read.target])).digest('hex')
  }
}

// Only an explicitly connected ChimpVibe account can offer a connector-wide choice.
// Keep its register key distinct from every prior per-tool and exact-input approval.
const privateDraftAction = /^chimpvibe_(?:fork_from|begin_draft|new_game|draft_(?:write|patch|patch_many|heartbeat|probe|record_build|validate)|(?:draft|source)_(?:import_(?:begin|chunk|commit|status)|export_(?:begin|read)))$/
export function chimpVibePermission(project: string, projectPath: string, binding: string, tool: string, input: Record<string, unknown>): VerifiedToolRead | null {
  const action = chimpVibeAction(tool)
  if (!action || !binding || !input || Object.getPrototypeOf(input) !== Object.prototype) return null
  if (!connectorReadListed('chimpvibe', action) && !privateDraftAction.test(action)) return null
  if (/^chimpvibe_(?:tree|maintainers|draft_status|my_submissions|games|guide)$/.test(action) && !reviewedRequest(tool, input)) return null
  if (input.remove === true || (Array.isArray(input.edits) && input.edits.some(edit => edit?.remove === true))) return null
  return {
    project, projectPath, binding, tool: 'mcp__chimpvibe', toolLabel: 'ChimpVibe MCP', label: 'ChimpVibe MCP',
    scope: createHash('sha256').update(JSON.stringify([projectPath, binding, tool, input])).digest('hex')
  }
}

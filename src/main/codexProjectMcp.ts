import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { askOwnerChoiceInChat, codexReadAllowed, toolReadAllowed } from './chat'
import { BUILT_IN_MCP } from '../shared/mcpShared'
import { stillAsks, type BypassAsks } from '../shared/bypass'
import { gateOf } from '../shared/bypassGate'
import { spendVerdict } from '../shared/moneyGuard'
import { redactMcpText } from './mcpFixCore'
import type { projectMcpServers } from './mcpSharedCore'
import { codexUntrustArgs, codexWorkerEnv } from './codexGuardCore'
import { CODEX_MCP_FILE_STORE, codexMcpListArgs, readManagedMcp, sameCodexAddress } from './codexMcpProfileCore'
import { officialChimpVibe, readBinding } from './codexMcpReadCore'
import { confirmToolPermission, type ToolReadBinding } from './toolPermissionCore'

export const PROJECT_MCP_HEADER_ENV_PREFIX = 'EVANI_MCP_HEADER_'

const validName = (name: string): boolean => /^[A-Za-z0-9_-]+$/.test(name) && !['evani', ...BUILT_IN_MCP].includes(name.toLowerCase())
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/
const headerName = /^[A-Za-z0-9_-]+$/
const literal = (value: string): boolean => !value.includes('\0') && !value.includes('${')
const plainArg = (value: string): boolean => literal(value) && redactMcpText(value) === value
const table = (values: [string, string][]): string => `{ ${values.map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join(', ')} }`

// PermissionRequest follows the normal guard checks. Bypass answers the individual call,
// without writing a grant to the register or changing the server's Codex permissions.
export async function confirmCodexMcp(o: {
  projectId: string; projectPath: string; runId: string
  servers: readonly string[]; launch: ReturnType<typeof projectMcpServers>
  live: () => ReturnType<typeof projectMcpServers> | null
  ask: typeof askOwnerChoiceInChat
  binding?: (action: string) => ToolReadBinding | undefined
  canRemember?: () => boolean
  bypass?: () => BypassAsks | undefined
  register?: typeof toolReadAllowed
  legacyRead?: typeof codexReadAllowed
  restriction?: () => string | null
}, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
  const match = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_.-]+)$/.exec(tool)
  if (!match) return false
  const [, server, action] = match
  if (!validName(server) || server === 'codex_apps' || !o.servers.includes(server) || !Object.hasOwn(o.launch.enabled, server)) return false
  const active = () => {
    if (signal.aborted) return false
    const now = o.live()
    return !!now && !now.disabled.includes(server) && Object.hasOwn(now.enabled, server) && isDeepStrictEqual(now.enabled[server], o.launch.enabled[server])
  }
  if (o.launch.disabled.includes(server) || !active()) return false
  const asks = o.bypass?.()
  if (asks && !o.restriction?.() && o.canRemember?.() !== false) {
    const gate = gateOf(tool, input, o.projectPath)
    if (!stillAsks(gate, asks) && !spendVerdict(tool, input, { projectPath: o.projectPath })) return true
  }
  return confirmToolPermission({
    ...o, active,
    binding: server === 'chimpvibe' ? o.binding?.(action) : undefined,
    bindingReason: 'OpenAI could not verify the ChimpVibe connection or its sign-in for this read',
    restriction: () => o.restriction?.() ?? (o.canRemember?.() === false ? 'this job requires you to approve each request' : null)
  }, tool, input, signal)
}

/**
 * Adapt the project's enabled MCP servers to Codex without editing either provider's settings.
 * `managed`: servers Evani.App registered (switched off) in this account's Codex folder for a browser sign-in, by name
 * and the address it registered (codexMcpProfileCore.ts, TOOL-37): switched on only where this project's servers start
 * (REPO-18) and only when this project's server of that name has that address, off everywhere else, and read with the
 * sign-in kept in that folder's own file. A project whose server of that name has another address never gets the
 * account's signed-in one.
 */
export function codexProjectMcpConfig(servers: ReturnType<typeof projectMcpServers>, native: ReadonlySet<string> = new Set(), managed: ReadonlyMap<string, string> = new Map(), nativeOff: ReadonlySet<string> = new Set()): { args: string[]; env: Record<string, string>; approvalServers: string[] } {
  const args: string[] = []
  const approvalServers: string[] = []
  const env: Record<string, string> = {}
  let managedOn = false
  for (const name of servers.disabled) {
    if (validName(name) && native.has(name)) args.push('-c', `mcp_servers.${name}.enabled=false`)
  }
  for (const name of managed.keys()) {
    if (validName(name) && native.has(name) && !servers.enabled[name] && !servers.disabled.includes(name)) args.push('-c', `mcp_servers.${name}.enabled=false`)
  }
  for (const [name, server] of Object.entries(servers.enabled)) {
    if (!validName(name)) continue
    // CLI overrides merge fields. Keep an existing native connector's transport and authentication
    // together, since combining its command or URL with a different transport prevents startup.
    if (native.has(name)) {
      const registered = managed.get(name)
      if (registered !== undefined) {
        const ours = typeof (server as { url?: unknown }).url === 'string' && sameCodexAddress(registered, (server as { url: string }).url)
        managedOn ||= ours
        args.push('-c', `mcp_servers.${name}.enabled=${ours}`)
        if (!ours) continue
      } else if (servers.explicitlyOn?.includes(name)) args.push('-c', `mcp_servers.${name}.enabled=true`)
      else if (nativeOff.has(name)) continue
      approvalServers.push(name)
      continue
    }
    let transport: string
    if (server.type === 'stdio') {
      const { command } = server
      const commandArgs: string[] = server.args ?? []
      const values = Object.entries(server.env ?? {})
      if (typeof command !== 'string' || !command.trim() || !plainArg(command) || !plainArg(commandArgs.join(' '))) continue
      const safe = values.every(([key, value]) => envName.test(key) && typeof value === 'string' && plainArg(value) && redactMcpText(`${key.toLowerCase()}=${value}`) === `${key.toLowerCase()}=${value}`)
      // Codex needs a per-server env table for these names. An inline table appears in process arguments.
      if (!safe) continue
      transport = `command=${JSON.stringify(command)}, args=${JSON.stringify(commandArgs)}, env=${table(values as [string, string][])}`
    } else if (server.type === 'http') {
      if (typeof server.url !== 'string' || !plainArg(server.url)) continue
      let url: URL
      try { url = new URL(server.url) } catch { continue }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
      const values = Object.entries(server.headers ?? {})
      if (!values.every(([key, value]) => headerName.test(key) && typeof value === 'string' && literal(value) && !/[\r\n]/.test(value))) continue
      const names: [string, string][] = []
      for (const [key, value] of values as [string, string][]) {
        const variable = `${PROJECT_MCP_HEADER_ENV_PREFIX}${Object.keys(env).length + 1}`
        env[variable] = value
        names.push([key, variable])
      }
      transport = `url=${JSON.stringify(server.url)}, env_http_headers=${table(names)}`
    } else continue
    args.push('-c', `mcp_servers.${name}={ ${transport}, enabled=true, startup_timeout_sec=15 }`)
    approvalServers.push(name)
  }
  if (managedOn) args.push('-c', CODEX_MCP_FILE_STORE)
  return { args, env, approvalServers: approvalServers.filter(name => !servers.disabled.includes(name) && name !== 'codex_apps' && !name.includes('__')) }
}

/** Read effective native server names without connecting or changing the account configuration. */
function nativeServers(exe: string, home: string, cwd: string, managedChimpVibe: boolean): Promise<any[] | null> {
  return new Promise(resolve => {
    // Codex reports "unsupported" for a disabled server, even when signed in. Mirror
    // the project's launch flags for this read only. The account config stays disabled.
    const list = managedChimpVibe ? ['-c', 'mcp_servers.chimpvibe.enabled=true', ...codexMcpListArgs()] : ['mcp', 'list', '--json']
    execFile(exe, [...codexUntrustArgs([cwd]), ...list], {
      cwd, env: codexWorkerEnv(process.env, { CODEX_HOME: home }), timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true
    }, (error, stdout) => {
      if (error) return resolve(null)
      try {
        const rows: unknown = JSON.parse(stdout)
        resolve(Array.isArray(rows) && rows.every(row => typeof row?.name === 'string') ? rows : null)
      } catch { resolve(null) }
    })
  })
}

export async function prepareCodexProjectMcp(servers: ReturnType<typeof projectMcpServers>, exe: string, home: string, cwd: string, attachedFingerprint?: string | null): Promise<ReturnType<typeof codexProjectMcpConfig> & { fingerprint?: string; binding?: (action: string) => ToolReadBinding | undefined }> {
  const managed = readManagedMcp(home)
  // Verify a managed ChimpVibe connection against the same account-local
  // OAuth store used by the worker, including when rechecking a pending card.
  const managedChimpVibe = officialChimpVibe(servers.enabled.chimpvibe) && !servers.disabled.includes('chimpvibe') &&
    managed.chimpvibe?.url === servers.enabled.chimpvibe?.url
  const rows = Object.keys(servers.enabled).length || servers.disabled.length ? await nativeServers(exe, home, cwd, managedChimpVibe) : null
  if (!rows) return { args: [], env: {}, approvalServers: [] }
  const config = codexProjectMcpConfig(servers, new Set(rows.map(r => r.name)),
    new Map(Object.entries(managed).map(([name, s]) => [name, s.url])), new Set(rows.filter(r => r.enabled === false).map(r => r.name)))
  // The host keeps the original transports. Restore saved approvals only for that exact launch.
  const native = rows.filter(row => config.approvalServers.includes(row.name))
  const launchHash = (entries: typeof native) =>
    createHash('sha256').update(JSON.stringify([home, cwd, servers.enabled, managed, entries, config])).digest('hex')
  const fingerprint = launchHash(native)
  if (attachedFingerprint !== undefined && attachedFingerprint !== fingerprint) {
    // The first host fingerprint used Codex's disabled account listing. The same managed
    // server was enabled for the actual launch. Only those two reported fields can differ.
    const previous = native.map(row => managedChimpVibe && row.name === 'chimpvibe' && row.enabled === true && row.auth_status === 'o_auth'
      ? { ...row, enabled: false, auth_status: 'unsupported' }
      : row)
    if (attachedFingerprint !== launchHash(previous)) {
      // Older helpers have no fingerprint. Their existing permission hook can still follow Bypass.
      return { args: [], env: {}, approvalServers: attachedFingerprint === null ? config.approvalServers : [] }
    }
  }
  return { ...config, fingerprint, binding: action => {
    const id = readBinding(servers, rows, managed.chimpvibe, home, action)
    if (!id) return undefined
    const connector = managed.chimpvibe?.at > 0 && native.some(row => row.name === 'chimpvibe' && row.auth_status === 'o_auth')
    return { id, connector, current: async () => {
      const now = await nativeServers(exe, home, cwd, managedChimpVibe)
      return !!now && readBinding(servers, now, readManagedMcp(home).chimpvibe, home, action) === id
    } }
  } }
}

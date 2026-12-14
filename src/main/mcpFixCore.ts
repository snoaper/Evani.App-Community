// "Ask Claude to fix" in the MCP tab: the message sent to the orchestrator, with
// secrets taken out, and a gate so one failure is only sent once.
// No Electron here: tests run it in Node (tests/mcpFix.test.mjs).

import type { McpServer } from '../shared/types'
import { needsFix } from '../shared/mcpFix'
import { redactSecrets } from './secretRedact'

export { needsFix }

const HIDDEN = '••••'

// Names whose values are secrets: api_key, token, password, auth, sig...
const SECRET_NAME = String.raw`[\w.-]*(?:key|token|secret|passw(?:or)?d|pwd|auth|credential|signature|sig|session|bearer)[\w.-]*`

// Takes secrets out of a command line, URL, header or error text. Safe to run
// twice. Also masks what the key vault knows (secretRedact.ts).
export function redactMcpText(text: string): string {
  let out = String(text ?? '')
  // user:password@host in a URL
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, `$1$2:${HIDDEN}@`)
  // ?key=… &token=… : by name, and any long token-like value
  out = out.replace(/([?&;])([^=&\s#"']+)=([^&\s#"']*)/g, (m, sep: string, name: string, value: string) =>
    value && (new RegExp(`^${SECRET_NAME}$`, 'i').test(name) || looksLikeToken(value)) ? `${sep}${name}=${HIDDEN}` : m
  )
  // Authorization: Bearer x / Authorization: x / X-Api-Key: x (headers, also inside -H "…")
  out = out.replace(new RegExp(String.raw`(\b(?:authorization|proxy-authorization|${SECRET_NAME})\s*[:=]\s*)(?:(bearer|basic|token)\s+)?([^\s"',;&]+)`, 'gi'), (m, head: string, scheme: string | undefined, value: string) =>
    value === HIDDEN ? m : `${head}${scheme ? scheme + ' ' : ''}${HIDDEN}`
  )
  // Bearer x anywhere
  out = out.replace(/\b(bearer|basic)\s+(?!••••)[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`)
  // --api-key x / --token=x
  out = out.replace(new RegExp(String.raw`(--${SECRET_NAME})(=|\s+)(?!-|••••)(?:"[^"]*"|'[^']*'|[^\s"']+)`, 'gi'), (_m, flag: string, sep: string) => `${flag}${sep === '=' ? '=' : ' '}${HIDDEN}`)
  // Environment assignments (-e NAME=value, NAME=value): the value goes whatever the name
  out = out.replace(/(^|[\s"'])([A-Z][A-Z0-9_]{1,}=)(?!••••)("[^"]*"|'[^']*'|[^\s"']+)/g, `$1$2${HIDDEN}`)
  // Well-known token shapes anywhere
  out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g, HIDDEN)
  return redactSecrets(out)
}

function looksLikeToken(value: string): boolean {
  return value.length >= 24 && /[A-Za-z]/.test(value) && /\d/.test(value) && /^[A-Za-z0-9._~+/=-]+$/.test(value)
}

// When `claude` itself can't be started (not installed, or the set path is wrong), the
// MCP tab says so in plain words instead of Node's "spawn claude ENOENT".
export const CLAUDE_MISSING = "Evani.App can't find Claude Code on this PC, so it can't check these servers yet. Once Claude Code is installed (or its location is set in Settings), they show here."
export function plainMcpError(e: unknown): Error {
  const text = e instanceof Error ? e.message : String(e ?? '')
  return /\bspawn\b.*\bENOENT\b|\bENOENT\b.*\bspawn\b/i.test(text) ? new Error(CLAUDE_MISSING) : e instanceof Error ? e : new Error(text)
}

// What the MCP tab shows: the same servers with secrets out of the command, URL and status.
export function safeServers(servers: McpServer[]): McpServer[] {
  return servers.map((s) => ({ ...s, target: redactMcpText(s.target), status: redactMcpText(s.status) }))
}

// Splits "✗ Failed to connect — -32602: …" into the state and the error text.
function splitStatus(status: string): { state: string; error: string } {
  const m = status.match(/^(.*?)\s+[—–-]\s+(.+)$/su)
  return m ? { state: m[1].trim(), error: m[2].trim() } : { state: status.trim(), error: '' }
}

export function buildFixMessage(server: McpServer): string {
  const status = redactMcpText(server.status).trim()
  const { state, error } = splitStatus(status)
  const name = redactMcpText(server.name).trim()
  const lines = [
    'This message was sent by me (the user) pressing "Ask the agent to fix" on a failed server in Evani.App\'s MCP tab.',
    '',
    `My MCP server "${name}" is not working. Please diagnose why it can't connect and fix it.`,
    '',
    `- Server: ${name}`,
    `- Scope: ${server.scope || 'unknown'}`,
    `- Status: ${state}`,
    ...(error ? [`- Error: ${error}`] : []),
    `- Config: ${redactMcpText(server.target).trim() || '(none shown)'}`,
    '',
    'Secrets (keys, tokens, env values) are hidden above. If you need the real config, read it with `claude mcp get ' + name + '` and don\'t paste secret values into chat. Tell me what was wrong and what you changed.'
  ]
  return lines.join('\n')
}

// One send per failure: pressing the button again for the same status does
// nothing. It re-arms once the status changes (observe) and fails again.
export interface FixGate {
  claim(projectId: string, name: string, status: string): boolean // false: already sent for this failure
  release(projectId: string, name: string): void // the send failed: allow a retry
  observe(projectId: string, servers: McpServer[]): void // a fresh list: forget servers whose status changed or went away
}

export function createFixGate(): FixGate {
  const sent = new Map<string, string>() // project + name -> status that was sent
  const key = (p: string, n: string) => `${p}\n${n}`
  return {
    claim(projectId, name, status) {
      const k = key(projectId, name)
      if (sent.get(k) === status) return false
      sent.set(k, status)
      return true
    },
    release: (projectId, name) => void sent.delete(key(projectId, name)),
    observe(projectId, servers) {
      for (const [k, status] of [...sent]) {
        const [p, n] = k.split('\n')
        if (p !== projectId) continue
        if (!servers.some((s) => s.name === n && s.status === status)) sent.delete(k)
      }
    }
  }
}

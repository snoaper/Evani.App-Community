// The AI's browser policy, enforced in the main process (the settings and their rules:
// src/shared/browserAgentPolicy.ts). One entry point, checkAgentNavigation, for every way
// the AI reaches a page in the Browser tab: opening an address, a new tab, a new window,
// a redirect, or using the page that is open now. browserSites.ts runs it before and after
// each browser_* step (gateAgentNavigation adds the card for Ask mode); the Browser's tab
// actions call the same gate for agent-opened tabs.
//
//   off                         refused: BROWSER_AGENT_OFF_TEXT
//   a blocked site (any mode)   refused, no card: the AI can't even ask for it
//   pages on this computer      allowed (dev servers, Evani.App's own pages)
//   Block list mode             any other site allowed, no card
//   Ask mode                    allowed once the user allowed that site in this chat;
//                               otherwise "ask": the existing Allow this site card
//
// The user's own navigation (initiator "user") is never gated.
// No Electron imports: tests/browserAgentPolicy.test.mjs runs it in Node.

import { BROWSER_AGENT_OFF_TEXT, blockedBy, hostKey, type BrowserAgentPolicy } from '../shared/browserAgentPolicy'
import { isLocalOrigin, siteOrigin, type SiteCheck } from './browserSiteCore'

export type AgentNavKind = 'navigate' | 'newTab' | 'newWindow' | 'redirect' | 'use'

export interface AgentNavRequest {
  url: string
  kind: AgentNavKind
  projectId: string
  chatId: string // the chat whose approvals count (browserSites.ts chatScope)
  initiator?: 'agent' | 'user' // default agent; the user's own navigation is never gated
}

export type AgentNavDecision =
  | { decision: 'allow'; origin: string | null }
  | { decision: 'ask'; origin: string }
  | { decision: 'refuse'; origin: string | null; reason: string }

export interface AgentPolicyDeps {
  policy(): BrowserAgentPolicy
  approvedInChat(chatId: string, origin: string): boolean
}

const blockedText = (host: string, kind: AgentNavKind) =>
  `${kind === 'redirect' ? `The page tried to move to ${host}, which` : host} is on the blocked sites list in Settings, so the AI can’t open or use it. Don’t try to reach it another way; carry on without it, and tell the user if it matters.`

export function createAgentPolicy(d: AgentPolicyDeps) {
  // Synchronous: allow, ask (Ask mode, not yet allowed in this chat) or refuse with a plain reason.
  function checkAgentNavigation(req: AgentNavRequest): AgentNavDecision {
    if (req.initiator === 'user') return { decision: 'allow', origin: siteOrigin(req.url) }
    const p = d.policy()
    if (!p.enabled) return { decision: 'refuse', origin: null, reason: BROWSER_AGENT_OFF_TEXT }
    const url = String(req.url ?? '')
    if (!url || url === 'about:blank') return { decision: 'allow', origin: null }
    const origin = siteOrigin(url)
    if (!origin) return { decision: 'refuse', origin: null, reason: 'Only http and https pages can be used.' }
    const host = hostKey(url)
    const hit = blockedBy(host, p.blocked)
    if (hit) return { decision: 'refuse', origin, reason: blockedText(host!, req.kind) }
    if (isLocalOrigin(origin)) return { decision: 'allow', origin }
    if (p.mode === 'blocklist') return { decision: 'allow', origin }
    if (d.approvedInChat(req.chatId, origin)) return { decision: 'allow', origin }
    return { decision: 'ask', origin }
  }

  // With the card: "ask" shows the existing Allow this site card (scoped to the chat) and waits.
  async function gateAgentNavigation(
    req: AgentNavRequest,
    o: { reason: string; agentId?: string; signal?: AbortSignal; ask(req: AgentNavRequest, reason: string, agentId: string, signal?: AbortSignal): Promise<SiteCheck> }
  ): Promise<{ ok: true } | { ok: false; text: string }> {
    const r = checkAgentNavigation(req)
    if (r.decision === 'allow') return { ok: true }
    if (r.decision === 'refuse') return { ok: false, text: r.reason }
    const answer = await o.ask(req, o.reason, o.agentId ?? 'helper', o.signal)
    if (answer.ok) return { ok: true }
    return { ok: false, text: answer.text }
  }

  return { checkAgentNavigation, gateAgentNavigation }
}

export type AgentPolicy = ReturnType<typeof createAgentPolicy>

// Did a step land on another site than the one it was checked for? (A redirect, a link the
// AI clicked, a page that opened another.) Same host: nothing new to check.
export function landedElsewhere(before: string | null | undefined, after: string | null | undefined): boolean {
  if (!after || after === 'about:blank') return false
  return siteOrigin(after) !== siteOrigin(before ?? '')
}

// ---- Per-chat approvals in the saved site list (browser-sites.json) ----
// Keys "chat:<projectId>:<session>" hold one chat's allowed sites; at most `max` chats are kept
// (the ones used longest ago go first). Project keys from before (no "chat:") are left alone.

export const CHAT_SCOPE_PREFIX = 'chat:'
export const MAX_CHAT_SCOPES = 100

export const chatScopeKey = (projectId: string, session: string | null | undefined) => `${CHAT_SCOPE_PREFIX}${projectId}:${session || 'new'}`

export function projectOfScope(scope: string): string | null {
  if (!scope.startsWith(CHAT_SCOPE_PREFIX)) return null
  const rest = scope.slice(CHAT_SCOPE_PREFIX.length)
  const at = rest.lastIndexOf(':')
  return at > 0 ? rest.slice(0, at) : null
}

export function pruneChatScopes<T extends { at: number }>(file: Record<string, T[]>, max = MAX_CHAT_SCOPES): Record<string, T[]> {
  const chats = Object.keys(file).filter((k) => k.startsWith(CHAT_SCOPE_PREFIX))
  if (chats.length <= max) return file
  const latest = (k: string) => Math.max(0, ...file[k].map((e) => e.at || 0))
  const drop = chats.sort((a, b) => latest(a) - latest(b)).slice(0, chats.length - max)
  const next = { ...file }
  for (const k of drop) delete next[k]
  return next
}

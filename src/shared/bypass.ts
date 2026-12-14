// "Bypass permissions": when a project's chat is on Bypass, the agent has full
// permission except for two kinds of step (src/shared/bypassGate.ts says how each is
// detected):
//   - publishing to a live website, or a package or public release (one card per
//     deploy or package);
//   - making a payment (purchases, credits, top-ups, subscriptions, paid cloud).
// Your API keys have their own short rule on top, in every mode (src/shared/keyFolderKeys.ts,
// src/main/keyFolderGate.ts): a key a project doesn't use freely yet asks each time, and so does reading
// the whole folder until the project is allowed to; changing it asks every time; listing never asks.
// Everything else goes ahead without a card, wherever it asked from: reading,
// editing, every delete, installs, builds, tests, git and shell commands, copies
// outside the folder. Ambiguous steps go ahead unless they clearly publish live or
// spend money.
//
// Two halves, both pure:
//   - bypassAnswer: a permission question that reached Evani.App on Bypass (asked
//     before the switch, a hook or ask rule, Claude Code's own hard stops). Evani.App
//     answers it itself unless the step is gated.
//   - bypassHookAnswer: on Bypass, Claude Code doesn't ask Evani.App at all, so a
//     gated step would run unasked. The chat's PreToolUse hook (chat.ts) returns
//     "ask" for gated steps, which makes Claude Code ask even on Bypass; the card
//     then shows once (permissionDedupeCore.ts).
// Evani.App's own guards are never touched: they refuse a step before it gets this
// far (private data, Publish, the folder lock, Burn mode, the safe pause, the safety
// list's blocks). Its own card-backed tools (library publish, mail, X drafts) keep
// their own cards and count as allowed here, so you are never asked twice.
//
// Bypass and the safety level: the safety level decides what Evani.App may allow
// for you while you're away or in Burn mode, in any mode. Bypass is the more
// specific choice, made for one project: it wins for that project, even on "Ask me
// for everything". Other modes always ask (the away and Burn rules then use the
// safety level).
//
// Pure, so tests/bypass.test.mjs and tests/bypassGate.test.mjs check it.

import { stepCategory, type SafetyLevel, type SafetyStep } from './safety'
import { gateOf, type GateVerdict } from './bypassGate'

// Settings › Chat & agents › Safety: "On Bypass, still ask before: spending money,
// publishing something live". Both on unless you turn them off; with both off,
// nothing on Bypass asks at all except your API keys' own card (src/shared/keyFolderKeys.ts);
// Evani.App's hard blocks, such as its private data, still refuse a step without a card. Read when each step
// is decided, never kept from start-up.
export interface BypassAsks {
  spend: boolean
  publish: boolean
}
export const DEFAULT_BYPASS_ASKS: BypassAsks = { spend: true, publish: false }

export function bypassAsksOf(settings: { bypassAsk?: Partial<BypassAsks> } | undefined): BypassAsks {
  const b = settings?.bypassAsk
  return {
    spend: typeof b?.spend === 'boolean' ? b.spend : DEFAULT_BYPASS_ASKS.spend,
    publish: typeof b?.publish === 'boolean' ? b.publish : DEFAULT_BYPASS_ASKS.publish
  }
}

// Whether a step the gate flagged still asks on Bypass, with your choices.
export function stillAsks(gate: GateVerdict, asks: BypassAsks = DEFAULT_BYPASS_ASKS): boolean {
  if (gate.kind === 'spend') return asks.spend
  if (gate.kind === 'publish-live') return asks.publish
  return false
}

// Publishing something live goes ahead with no card and no question (ASK-25): the step's mode is Bypass and the owner
// switched off "Even on Bypass, ask before: Publishing something live". Every publish gate in Evani.App's own code and the
// rules agents are given read this one answer (the library's Publish, claude.ai pages, deploy and release commands).
// Spending money, GitHub pushes (REPO-02), Evani.commons version approval (REPO-09) and messages sent for the owner are
// never decided here.
export function publishGoesAhead(mode: string | undefined, asks: BypassAsks = DEFAULT_BYPASS_ASKS): boolean {
  return mode === 'bypassPermissions' && !asks.publish
}

// The mode a project's steps are judged by: its chat's mode as its running session last said it, else the mode the
// owner chose for the project (orchestrator.ts startingMode). A chat with no running session (opened idle after a
// restart, replaced by an account move or a fresh conversation, waiting for room to start) has no mode of its own
// yet; its helpers keep working meanwhile, and their steps must not lose Bypass in that gap (the owner, 2026-10-29:
// cards for a helper's test run and code edit in its own worktree, on a project set to Bypass).
export function effectiveMode(live: string | undefined, saved: string | undefined): string | undefined {
  return live || saved || undefined
}

export interface BypassQuestion {
  mode: string | undefined // the chat's permission mode now
  safety: SafetyLevel // your safety level: shown here because it never overrides Bypass
  tool: string
  input: unknown
  projectPath: string
  asks?: BypassAsks // your Bypass choices (both on when left out)
}

export interface BypassAnswer {
  answer: 'allow' | 'ask'
  step: SafetyStep
  gate: GateVerdict
}

export function bypassAnswer(q: BypassQuestion): BypassAnswer {
  const step = stepCategory(q.tool, q.input, q.projectPath)
  const gate = gateOf(q.tool, q.input, q.projectPath)
  const allow = q.mode === 'bypassPermissions' && !stillAsks(gate, q.asks)
  return { answer: allow ? 'allow' : 'ask', step, gate }
}

// What the chat's PreToolUse hook answers: "ask" for a gated step on Bypass (so
// Claude Code asks Evani.App even there), and nothing otherwise (other modes ask
// as they always did).
export interface BypassHookOutput {
  hookSpecificOutput?: { hookEventName: 'PreToolUse'; permissionDecision: 'ask'; permissionDecisionReason: string }
}

export function bypassHookAnswer(mode: string | undefined, tool: string, input: unknown, projectPath: string, asks?: BypassAsks): BypassHookOutput {
  if (mode !== 'bypassPermissions') return {}
  const gate = gateOf(tool, input, projectPath)
  if (!stillAsks(gate, asks)) return {}
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `Bypass permissions still asks before this step: ${gate.why}.`
    }
  }
}

// Settings' words for how the two relate.
export const BYPASS_SAFETY_NOTE =
  'A project on Bypass permissions has full permission, whatever the level here: edits, deletes, installs, builds and commands never stop to ask. ' +
  'It asks only before publishing to a live website or a package (each one on its own), or making a payment, and you can turn either of those off below. ' +
  'Your API keys keep their own rule even on Bypass: a project asks before using each key, until you let it use that key freely, and every time a step would change your keys folder. ' +
  "This level decides what Evani.App may allow for you while you're away or in Burn mode."

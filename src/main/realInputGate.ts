// The real mouse and keyboard gate (realInputGateCore.ts has the rules): a
// PreToolUse hook on every orchestrator and web chat (orchestrator.ts,
// webChats.ts). The card is raised and answered in attention.ts (it can't be
// imported here: that would loop back through chat.ts), which calls
// setRealInputWiring; the banner and "Free my mouse" are in freeMouse.ts.

import { randomUUID } from 'node:crypto'
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { createRealInputGate, type RealInputAsk, type RealInputSession } from './realInputGateCore'
import { ownerWordLine } from './ownerGrants'

interface Wiring {
  away(): boolean
  waitMs(): number
  raise(ask: RealInputAsk): boolean
  close(key: string, why: string): void
}

let wiring: Wiring | null = null
export function setRealInputWiring(w: Wiring): void {
  wiring = w
}

const listeners = new Set<(sessions: RealInputSession[]) => void>()
export function onRealInputSessions(fn: (sessions: RealInputSession[]) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export const realInputGate = createRealInputGate({
  away: () => wiring?.away() ?? true, // not wired yet: refuse rather than guess
  ask: (ask) => wiring?.raise(ask) ?? false,
  close: (key, why) => wiring?.close(key, why),
  waitMs: () => wiring?.waitMs() ?? 30 * 60_000,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  now: Date.now,
  newId: randomUUID,
  changed: (sessions) => {
    for (const fn of listeners) fn(sessions)
  },
  log: (message) => console.warn(message),
  // Stage 6 T4: the owner's own typed message allowed their mouse and keyboard for this job ("you can use my mouse").
  ownerWord: (projectId, agentId, tool, input) => ownerWordLine(projectId, agentId, tool, input, { claim: { action: 'real-input', target: '' } })
})

// The hook for a project's chat (null: a chat with no project, where real input is simply refused).
// It may wait as long as the longest wait for an answer, so its own timeout is a little longer.
export function realInputGuard(projectId: string | null): HookCallbackMatcher {
  const seconds = Math.ceil((wiring?.waitMs() ?? 30 * 60_000) / 1000) + 120
  return { timeout: seconds, hooks: [async (input, _toolUseId, options) => (await realInputGate.hook(projectId, input, options?.signal)) as any] }
}

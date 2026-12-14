// The owner's own Allow of a publish step CEO mode held for him (OWN-13; the fourth review's M1), kept for a few
// minutes so the tool's own publish card doesn't ask him a second time about the same step. In CEO mode, while he holds
// something (or his holds aren't known), the step's permission card waits for his own click (chat.ts, moneyGuard.ts);
// once he allows it, the library's Publish (evaniToolsCore.ts) goes ahead as his publish switch says, once.
// Only chat.ts notes one, and only for his own click (never CEO mode, "I'm away", Burn mode or an agent). Each is used
// once. Pure (no Electron), so tests/ceoModeReview4.test.mjs checks it.

export const OWNER_STEP_ALLOW_MS = 10 * 60_000

// The publish tools whose own card follows the step's card: one family per card.
export function publishFamilyOf(tool: string | undefined): 'evani' | null {
  return /^mcp__vibedeck__evani_(publish|publish_version)$/.test(String(tool ?? '')) ? 'evani' : null
}

const allows = new Map<string, number[]>()
const keyOf = (projectId: string, agentId: string | undefined, family: string) => `${projectId}\u0000${agentId || 'orchestrator'}\u0000${family}`

/** His own click allowed this publish step (chat.ts, only `by === 'user'`). */
export function noteOwnerAllowedStep(projectId: string, agentId: string | undefined, tool: string, now = Date.now()): void {
  const family = publishFamilyOf(tool)
  if (!projectId || !family) return
  const k = keyOf(projectId, agentId, family)
  allows.set(k, [...(allows.get(k) ?? []).filter((t) => now - t < OWNER_STEP_ALLOW_MS), now].slice(-5))
}

/** Whether his own click allowed such a step in the last few minutes; uses it up. */
export function takeOwnerAllowedStep(projectId: string, agentId: string | undefined, family: 'evani', now = Date.now()): boolean {
  const k = keyOf(projectId, agentId, family)
  const fresh = (allows.get(k) ?? []).filter((t) => now - t < OWNER_STEP_ALLOW_MS && t <= now)
  if (!fresh.length) {
    allows.delete(k)
    return false
  }
  fresh.shift()
  if (fresh.length) allows.set(k, fresh)
  else allows.delete(k)
  return true
}

/** Tests: forget them all. */
export function clearOwnerAllowedSteps(): void {
  allows.clear()
}

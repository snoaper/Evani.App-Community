// Idle project chats let their Claude session go (owner's brief, 2026-11-08, "Lean memory, CPU and GPU use"; rule
// SAFE-20). Electron-free: tests/chatIdle.test.mjs.
//
// Why. Each project chat that has been opened keeps a Claude Code session running (about 450 MB and a trickle of CPU),
// and nothing ever let one go; Restart & update then opened every one of them again, with or without work, so the
// number only grew. On 2026-11-08 twelve sat idle all day (5.6 GB), while the owner worked in one or two.
//
// The rule. A chat's session is let go when it has been idle for IDLE_CLOSE_MS and it is not one of the KEEP_WARM_IDLE
// idle chats used most recently. Never when: it is mid-reply or starting; anything is waiting on it (a card, a queued or
// held message, a pending send, a helper or task of its project still running); it is the chat on screen, EVANI AI's,
// a web chat (claude.ai and the phone reach those), or the owner switched keep-warm on for it. Its conversation is saved
// as always: the next message (or opening the project) starts it again where it left off.

export const IDLE_CLOSE_MS = 10 * 60_000
export const KEEP_WARM_IDLE = 2 // owner's default, 2026-11-08: "2 finished helper sessions kept warm"
export const CHECK_EVERY_MS = 2 * 60_000

export interface ChatFact {
  projectId: string
  running: boolean // a session is running
  busy: boolean // mid-reply, starting or compacting
  web?: boolean
  onScreen?: boolean
  assistant?: boolean
  keepWarm?: boolean // the owner's keep-warm switch for this chat
  waiting: number // cards, queued or held messages, pending sends, tasks and helpers still running
  lastActiveAt: number // its last reply, message or start (0: unknown)
}

/** The chats whose session is let go now, oldest first. */
export function idleToClose(facts: readonly ChatFact[], now: number, o: { idleMs?: number; keep?: number } = {}): string[] {
  const idleMs = o.idleMs ?? IDLE_CLOSE_MS
  const keep = Math.max(0, o.keep ?? KEEP_WARM_IDLE)
  const idle = facts
    .filter((f) => f.running && !f.busy && !f.waiting && !f.web && !f.assistant && !f.keepWarm)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  // The one on screen stays and doesn't use one of the warm places.
  const others = idle.filter((f) => !f.onScreen)
  return others
    .slice(keep)
    .filter((f) => now - f.lastActiveAt >= idleMs)
    .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
    .map((f) => f.projectId)
}

/** A resume plan's project, as far as this rule needs it (shared/types.ts ResumePlanProject). */
export interface PlannedChat {
  projectId: string
  orchestratorWasBusy?: boolean
  interrupted?: readonly unknown[]
  message?: string
  yourMessage?: boolean
  heldStarts?: readonly string[]
  ownStep?: string
  appResumed?: readonly unknown[]
  lastActiveAt?: number
}

/** Something to carry on after the restart (the resume sends it a message, which starts its session anyway). */
export const hasCarryOn = (p: PlannedChat): boolean =>
  !!(p.orchestratorWasBusy || p.interrupted?.length || p.message || p.yourMessage || p.heldStarts?.length || p.ownStep || p.appResumed?.length)

/**
 * Restart & update: the chats the window starts a session for at once (update.ts reopenChats). Those with something
 * to carry on, and of the idle ones only the KEEP_WARM_IDLE used most recently; the others are opened without a
 * session by the resume itself (pause.ts carryOut) and start with their next message.
 */
export function reopenAfterRestart(projects: readonly PlannedChat[], keep = KEEP_WARM_IDLE): string[] {
  const out = projects.filter(hasCarryOn).map((p) => p.projectId)
  const idle = projects.filter((p) => !hasCarryOn(p)).sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  for (const p of idle.slice(0, Math.max(0, keep))) out.push(p.projectId)
  return out
}

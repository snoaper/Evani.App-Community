// The pre-flight gate in front of Restart & update (updatePreflightCore.ts), as a
// hook: updateWait.ts sets it; update.ts (the orchestrator's tool) and
// pauseControl.ts (every other way an update starts) ask it. No imports of either,
// so neither depends on the other through it.

import type { RestartRequest } from '../shared/types'
import type { GateAnswer } from './updatePreflightCore'

type Gate = (request: RestartRequest) => Promise<GateAnswer | null>
let gate: Gate | null = null

export function setUpdateGate(g: Gate): void {
  gate = g
}

// Null: no gate here (nothing builds from a folder, or not wired): go ahead.
export async function passUpdateGate(request: RestartRequest): Promise<GateAnswer | null> {
  return gate ? gate(request) : null
}

// The update didn't start: unfinished work would break it. Its message is for the user.
export class UpdateWaitingError extends Error {
  readonly waiting = true
  readonly answer: Extract<GateAnswer, { go: false }>
  constructor(answer: Extract<GateAnswer, { go: false }>) {
    super(answer.userText)
    this.answer = answer
  }
}

// An update on hold (pause.ts: it failed, and all work stays paused while the
// orchestrator fixes it): restart_and_update tries it again through this hook,
// which pauseControl.ts sets. Null: no update on hold, so the tool goes on as usual.
// Otherwise its reply for the orchestrator: the check failed again (what failed),
// or it passed and Evani.App is restarting (the user already confirmed this update).
// `ask`: it waits for the owner's own click again (CEO mode's guards changed since his click, S6): raise his card.
type HoldRetry = () => Promise<{ started: boolean; text: string; ask?: true } | null>
let holdRetry: HoldRetry | null = null

export function setHoldRetry(r: HoldRetry): void {
  holdRetry = r
}

export async function retryHeldUpdate(): Promise<{ started: boolean; text: string; ask?: true } | null> {
  return holdRetry ? holdRetry() : null
}

export const isUpdateWaiting =(e: unknown): e is UpdateWaitingError => !!(e && typeof e === 'object' && (e as { waiting?: unknown }).waiting === true)

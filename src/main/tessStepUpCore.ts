// Global EVANI AI steps up to a stronger model for ONE request, then steps back.
// Pure (no Electron, no Claude): src/main/tessHomeCore.ts supplies the session's
// setModel and runs the flow; the tests pass stand-ins.
//
// How a request goes:
//   1. She works on the normal model. If she judges it needs more thought she calls
//      step_up({reason}) first and ends her turn. That only records the wish: the model
//      is never switched while a tool call is running.
//   2. When her turn has ended cleanly, engage() switches the session to the strong
//      model and the request is sent to her again.
//   3. restore() always runs afterwards, whatever happened (success, error, stop, pause,
//      a closed session). If switching back fails the caller closes the session, so the
//      next message starts a fresh one on the normal model.
// The strong model is only ever set on the live session. It is never saved as her
// default: her saved state has no model, and every new session starts on `normal`.

export interface StepUpDeps {
  normal: string // her default model
  strong: string // the one she steps up to
  setModel: (model: string) => Promise<void>
  onChange?: (up: boolean) => void // the window shows "Thinking harder" while true
}

export interface StepUpToolResult {
  text: string
  isError?: boolean
}

export const STEP_UP_REASON_MAX = 200

const clip = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').replace(/</g, '‹').trim().slice(0, STEP_UP_REASON_MAX)

export class StepUp {
  private wish: string | null = null
  private isUp = false
  private readonly deps: StepUpDeps

  constructor(deps: StepUpDeps) {
    this.deps = deps
  }

  get up(): boolean {
    return this.isUp
  }

  // Why she asked (or null).
  get reason(): string | null {
    return this.wish
  }

  // Her step_up tool call. Only records the wish; nothing is switched here.
  request(reason: unknown): StepUpToolResult {
    if (this.isUp) return { text: 'You are already on the stronger model for this request: carry on with it.' }
    const why = clip(reason)
    if (!why) return { text: 'step_up needs a short "reason".', isError: true }
    this.wish = why
    return { text: 'Noted. End your turn now with no text: the app switches you to the stronger model and sends this request to you again.' }
  }

  // After a turn ended: should the request be run again on the strong model?
  // Only when she asked, it isn't already running on it, and her turn ended cleanly
  // (a failed or stopped turn is reported as it is, never retried behind the user's back).
  shouldEngage(turnEndedCleanly: boolean): boolean {
    return !!this.wish && !this.isUp && turnEndedCleanly
  }

  // Switch to the strong model. False: it didn't work, she stays on the normal one.
  async engage(): Promise<boolean> {
    try {
      await this.deps.setModel(this.deps.strong)
    } catch {
      this.wish = null
      return false
    }
    this.isUp = true
    this.deps.onChange?.(true)
    return true
  }

  // Back to the normal model. Safe to call any time, any number of times. False: the
  // session didn't take the switch back (it may be gone), so don't reuse it.
  async restore(): Promise<boolean> {
    const was = this.isUp
    this.wish = null
    this.isUp = false
    if (was) this.deps.onChange?.(false)
    if (!was) return true
    try {
      await this.deps.setModel(this.deps.normal)
      return true
    } catch {
      return false
    }
  }

  // The message that sends the request to her again on the strong model.
  continuation(): string {
    return (
      `The app has switched you to a stronger model for this one request (your reason: ${this.wish ?? 'none given'}). ` +
      'Do the user\'s last request in full now, as you normally would, then reply as usual. Nothing else about your rules or permissions has changed.'
    )
  }
}

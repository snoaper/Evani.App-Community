// The phone's send button, made honest (docs/remote.md, "Sending from the phone").
// A send is "pending" from the tap until the PC (through the relay) answers that it took the message. While one
// is pending for a project a second tap does nothing, so it cannot queue a duplicate. If the answer does not come
// in PHONE_SEND_TIMEOUT_MS, or comes back as an error, the caller shows the error and puts the typed words back.
// No automatic retry: the person taps send again. That is safe because the phone reuses one request ID for an
// unchanged message (remote/phoneSubmission.ts) and the PC answers a repeated ID with the first result.
// Electron-free and timer-injectable so tests can drive it with a fake clock.

export const PHONE_SEND_TIMEOUT_MS = 15_000
export const PHONE_SEND_TIMEOUT_TEXT = 'Evani.App didn’t confirm your message in 15 seconds. It may still arrive; your words are back in the box, so tap send to try again.'

export interface PhoneSendHandlers<T> {
  /** The PC took the message. `late`: it did so after the timeout had already been reported. */
  onAck(value: T, late: boolean): void
  /** No answer in time (`timedOut`) or an error came back. Nothing is retried. */
  onFail(message: string, timedOut: boolean): void
}

export interface PhoneSendTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const realTimers: PhoneSendTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }

export function createPhoneSend(options: { timeoutMs?: number; timers?: PhoneSendTimers; describe?: (error: unknown) => string } = {}) {
  const timeoutMs = options.timeoutMs ?? PHONE_SEND_TIMEOUT_MS
  const describe = options.describe ?? ((error: unknown) => error instanceof Error && error.message ? error.message : typeof error === 'string' && error ? error : 'The message was not sent.')
  const timers = options.timers ?? realTimers
  const inFlight = new Set<string>()
  return {
    /** True while a send for this key (a project) waits for its answer. */
    busy: (key: string): boolean => inFlight.has(key),
    /** Starts `run` unless one is already pending for the key. Returns false when it was blocked (nothing is sent). */
    start<T>(key: string, run: () => Promise<T>, handlers: PhoneSendHandlers<T>): boolean {
      if (inFlight.has(key)) return false
      inFlight.add(key)
      let state: 'waiting' | 'done' | 'timedOut' = 'waiting'
      const timer = timers.set(() => {
        if (state !== 'waiting') return
        state = 'timedOut'
        inFlight.delete(key)
        handlers.onFail(PHONE_SEND_TIMEOUT_TEXT, true)
      }, timeoutMs)
      let promise: Promise<T>
      try { promise = Promise.resolve(run()) } catch (e) { promise = Promise.reject(e) }
      promise.then(
        (value) => {
          const late = state === 'timedOut'
          if (state === 'done') return
          timers.clear(timer)
          state = 'done'
          // A late answer must not release a newer attempt's place.
          if (!late) inFlight.delete(key)
          handlers.onAck(value, late)
        },
        (error) => {
          // After a timeout the person has already been told; a later failure changes nothing.
          if (state !== 'waiting') return
          timers.clear(timer)
          state = 'done'
          inFlight.delete(key)
          handlers.onFail(describe(error), false)
        }
      )
      return true
    }
  }
}

export interface PhoneSendUi<T> {
  /** At the tap, before any network reply: show "Sending…" on the message, dim the button, take the words out of the box. */
  begin(): void
  /** The attempt is over, either way (take "Sending…" away). Runs before accepted/restore. */
  end(): void
  /** Failed or timed out: put the typed words back in the box. */
  restore(): void
  /** Failed or timed out: say so where the person can see it. */
  fail(message: string, timedOut: boolean): void
  /** The PC took the message (`late`: after a timeout was already shown). */
  accepted(value: T, late: boolean): void
}

/** The phone's whole send, in order. Returns false (and does nothing) when a send for this key is still pending. */
export function startPhoneSend<T>(send: ReturnType<typeof createPhoneSend>, key: string, deliver: () => Promise<T>, ui: PhoneSendUi<T>): boolean {
  if (send.busy(key)) return false
  ui.begin()
  return send.start(key, deliver, {
    // A late acknowledgement belongs to an attempt whose "Sending…" was already taken away (a newer one may be showing).
    onAck: (value, late) => { if (!late) ui.end(); ui.accepted(value, late) },
    onFail: (message, timedOut) => { ui.end(); ui.restore(); ui.fail(message, timedOut) }
  })
}

/** The words after a failed send: the original back in front of anything typed since, never doubled. */
export function restoredDraft(original: string, typedSince: string): string {
  if (!typedSince.trim()) return original
  if (typedSince.includes(original)) return typedSince
  return `${original}\n\n${typedSince}`
}

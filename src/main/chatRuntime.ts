// Chat owns the visible items and cards. Each engine owns its native stream.
// Starting a live runtime twice returns the same stream. A synchronous send
// refusal means nothing was accepted. Later failures travel through the stream
// and are never a signal to resubmit. Interrupt leaves the session available.
// Close is terminal and idempotent, including before start.
export type ChatTurnOutcome = 'ok' | 'error' | 'stopped'

export interface ChatRuntime<Input, Event> {
  start(): AsyncIterable<Event>
  send(message: Input): void
  interrupt(): Promise<void>
  close(): void
}

// Engine-initiated requests (questions and approvals) last at most one turn.
// A numeric or string ID may be reused later. An old callback must never
// answer or remove a newer request with the same ID.
export class RuntimeRequests {
  private active = new Map<number | string, AbortController>()

  get size(): number {
    return this.active.size
  }

  begin(id: number | string) {
    const previous = this.active.get(id)
    if (previous) {
      this.active.delete(id)
      previous.abort()
      return null // ambiguous ID, refuse both
    }
    const controller = new AbortController()
    this.active.set(id, controller)
    const current = () => this.active.get(id) === controller
    return {
      signal: controller.signal,
      current,
      finish: () => { if (current()) this.active.delete(id) }
    }
  }

  // An interrupt still permits a cancellation reply. Once a turn ends or
  // its transport is gone, even that reply belongs to an obsolete session.
  interrupt(): void {
    for (const controller of this.active.values()) controller.abort()
  }

  clear(): void {
    this.interrupt()
    this.active.clear()
  }
}

// Starts can wait for admission or a model to become available. Keep messages
// in the same inbox until the runtime starts, including pictures and ordering.
export class ChatInbox<Input> implements AsyncIterable<Input> {
  // Incoming messages append to queue. Flip a batch only once and pop from
  // its end, so a burst of engine events never shifts the whole array per read.
  private queue: Input[] = []
  private reading: Input[] = []
  private waiters: ((r: IteratorResult<Input>) => void)[] = []
  private closed = false

  push(message: Input): void {
    if (this.closed) throw new Error('The chat inbox is closed.')
    const wake = this.waiters.shift()
    if (wake) wake({ value: message, done: false })
    else this.queue.push(message)
  }

  close(): void {
    this.closed = true
    for (const wake of this.waiters.splice(0)) wake({ value: undefined, done: true })
  }

  // Messages waiting to be read (a start held for room keeps them here).
  get size(): number {
    return this.reading.length + this.queue.length
  }

  take(): Input[] {
    const out = this.reading.length ? this.reading.reverse().concat(this.queue) : this.queue
    this.reading = []
    this.queue = []
    return out
  }

  replace(test: (message: Input) => boolean, update: (message: Input) => Input): boolean {
    const next = this.reading.findLastIndex(test)
    if (next >= 0) {
      this.reading[next] = update(this.reading[next])
      return true
    }
    const at = this.queue.findIndex(test)
    if (at < 0) return false
    this.queue[at] = update(this.queue[at])
    return true
  }

  // For push-based engines. A synchronous refusal leaves the original
  // message first for take(), including its identity and attachments.
  async forwardTo<Wire>(
    runtime: Pick<ChatRuntime<Wire, unknown>, 'send'>,
    encode: (message: Input) => Wire,
    current: () => boolean
  ): Promise<void> {
    for await (const message of this) {
      if (!current()) return
      try {
        runtime.send(encode(message))
      } catch (error) {
        this.reading.push(message)
        throw error
      }
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Input> {
    return {
      next: () => {
        if (!this.reading.length && this.queue.length) {
          this.reading = this.queue.reverse()
          this.queue = []
        }
        if (this.reading.length) return Promise.resolve({ value: this.reading.pop()!, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      }
    }
  }
}

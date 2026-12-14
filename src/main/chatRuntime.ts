// Session lifecycle shared by chat engines. Chat owns the visible items, cards
// and listeners; a runtime owns delivery and the engine's event stream.
export interface ChatRuntime<Input, Event> {
  start(): AsyncIterable<Event>
  send(message: Input): void
  interrupt(): Promise<void>
  close(): void
}

// Starts can wait for admission or a model to become available. Keep messages
// in the same inbox until the runtime starts, including pictures and ordering.
export class ChatInbox<Input> implements AsyncIterable<Input> {
  private queue: Input[] = []
  private wake: ((r: IteratorResult<Input>) => void) | null = null
  private closed = false

  push(message: Input): void {
    if (this.wake) {
      this.wake({ value: message, done: false })
      this.wake = null
    } else this.queue.push(message)
  }

  close(): void {
    this.closed = true
    this.wake?.({ value: undefined, done: true })
  }

  // Messages waiting to be read (a start held for room keeps them here).
  get size(): number {
    return this.queue.length
  }

  take(): Input[] {
    const out = this.queue
    this.queue = []
    return out
  }

  replace(test: (message: Input) => boolean, update: (message: Input) => Input): boolean {
    const at = this.queue.findIndex(test)
    if (at < 0) return false
    this.queue[at] = update(this.queue[at])
    return true
  }

  [Symbol.asyncIterator](): AsyncIterator<Input> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.wake = resolve))
      }
    }
  }
}

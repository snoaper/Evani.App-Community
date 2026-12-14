// One dictation at a time across the window (the composer's mic and every
// <Dictate> field mic on cards, Settings…). A mic that starts while another box
// is still listening takes the slot and tells that one to finish: its words
// still go into its own box, never into the new one. The new mic then waits for
// the microphone to be free before it opens it (components/DictationButton.tsx).

export interface DictationSlot {
  // Take the slot for `owner`; `stop` finishes this owner's dictation. Returns
  // the previous holder's stop when another owner held it (call it), else null.
  take(owner: number, stop: () => void): (() => void) | null
  // Give the slot back, only if `owner` still holds it.
  release(owner: number): void
  holder(): number | null
}

export function createDictationSlot(): DictationSlot {
  let held: { owner: number; stop: () => void } | null = null
  return {
    take(owner, stop) {
      const before = held && held.owner !== owner ? held.stop : null
      held = { owner, stop }
      return before
    },
    release(owner) {
      if (held?.owner === owner) held = null
    },
    holder: () => held?.owner ?? null
  }
}

// Resolves true as soon as `ready()` holds (checked now and on every change
// `subscribe` reports), or false after `ms`.
export function whenReady(ready: () => boolean, subscribe: (listener: () => void) => () => void, ms: number): Promise<boolean> {
  if (ready()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    let unsubscribe = () => {}
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      unsubscribe()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), ms)
    const off = subscribe(() => {
      if (ready()) finish(true)
    })
    if (done) off()
    else unsubscribe = off
    if (ready()) finish(true)
  })
}

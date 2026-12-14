// A tap on a question card's option: exactly one answer goes out, and only the tapped option shows as picked.
//
// Before this, one shared `busy` flag disabled every option while the answer was on its way, and the browser dims
// every disabled button, so the card looked as if all of them had been pressed (most of all on the phone, where
// the answer travels through the relay and takes a moment). The card now remembers which option was tapped
// (pressView) and a guard refuses a second send while the first is still in flight (createSendGuard).

export type PressView = 'idle' | 'chosen' | 'faded'

// How option `index` looks while an answer is in flight. `pressed` is the tapped option, or null when nothing is.
export function pressView(pressed: number | null, index: number): PressView {
  if (pressed === null) return 'idle'
  return pressed === index ? 'chosen' : 'faded'
}

// The class names an option button carries for that look ('chosen' = selected, 'faded' = the others).
export function pressClass(pressed: number | null, index: number): string {
  const view = pressView(pressed, index)
  return view === 'idle' ? '' : view
}

// One send at a time: while a send is running, another tap (a double tap, a second option) does nothing.
export function createSendGuard() {
  let running = false
  return {
    get running(): boolean {
      return running
    },
    // Runs `fn` unless a send is already running; resolves to whether it ran.
    async run(fn: () => Promise<void>): Promise<boolean> {
      if (running) return false
      running = true
      try {
        await fn()
      } finally {
        running = false
      }
      return true
    }
  }
}

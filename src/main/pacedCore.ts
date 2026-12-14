// Long synchronous work in small pieces, so it never holds Evani.App's main process for long (no Electron).
//
// Why (the owner's health log, 28-29 Nov 2026): Disk clean-up's background passes asked the kept pictures' hold, the
// chat embeds' hold and a working copy's temp files about every item, and each ask walked whole folders (up to 200,000
// entries) with blocking reads: 14 of the 15 main-process stalls over 10 s (up to 113 s), which froze the window and
// the phone camera feed of a live stream.
//
// A walk is written once, as a generator that says `yield` wherever it may pause (each folder entry it looks at), and
// `yield*`s into the walks it calls. Two ways to run it, with exactly the same steps and answers:
//   - runNow: straight through, as before (an ask that can't wait: a removal's last look, a synchronous caller);
//   - runPaced: the same steps, handing the main process back (setImmediate) whenever PACE_SLICE_MS has passed.
// Each step is one small disk look, so no stretch on the main thread is much longer than a slice.
// Tests: tests/diskNoStall.test.mjs.

export type Paced<T> = Generator<void, T, void>

export const PACE_SLICE_MS = 12

export function runNow<T>(g: Paced<T>): T {
  let s = g.next()
  while (!s.done) s = g.next()
  return s.value
}

const turn = (): Promise<void> => new Promise<void>((r) => setImmediate(r))

export async function runPaced<T>(g: Paced<T>, sliceMs = PACE_SLICE_MS): Promise<T> {
  let from = Date.now()
  let s = g.next()
  while (!s.done) {
    if (Date.now() - from >= sliceMs) {
      await turn()
      from = Date.now()
    }
    s = g.next()
  }
  return s.value
}

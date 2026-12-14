// A link's callbacks (a message came, the link ended, its path moved) run inside the network helper's
// message handler: one that throws must never stop the others, nor reach the process as an uncaught
// error (a "ran into a problem" report for what is only a failed save). Each failure is logged once per
// callback name and reason, then the dispatcher carries on.
// tests/collabGuarded.test.mjs.

const seen = new Set<string>()
let logLine: (line: string) => void = (line) => console.warn(line)

const reasonOf = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300)

export function guarded(name: string, fn: () => void): void {
  try {
    fn()
  } catch (e) {
    const why = reasonOf(e)
    const key = `${name}\u0000${why}`
    if (seen.has(key)) return
    if (seen.size >= 200) seen.clear()
    seen.add(key)
    try {
      logLine(`[collab] ${name} failed and was skipped: ${why}`)
    } catch {
      /* a log that fails never stops the link either */
    }
  }
}

// Tests: where the lines go, and a fresh "logged once" memory.
export function setGuardedLog(fn: ((line: string) => void) | null): void {
  logLine = fn ?? ((line) => console.warn(line))
  seen.clear()
}

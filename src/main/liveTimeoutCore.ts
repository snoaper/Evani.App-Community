// A time limit that counts only the time this program was really running (evaniPlatformCore.ts
// send): AbortSignal.timeout(ms) counts wall time, so when the main process froze for 10-40 s
// (a long save, a busy loop) the limit ran out during the freeze and, when the program woke,
// its timer fired before the answer already waiting on the socket was read: the answer was
// thrown away. Here a small timer adds up the time between its ticks, but never more than two
// ticks for one gap, so a freeze costs at most a couple of seconds of the limit and the reply
// that arrived meanwhile is read first.

export interface LiveTimeout {
  signal: AbortSignal
  done(): void // stop counting (the request and its body are finished)
  spentMs(): number
}

export function liveTimeout(ms: number, o: { tickMs?: number; now?: () => number } = {}): LiveTimeout {
  const tick = Math.max(10, o.tickMs ?? 1000)
  const now = o.now ?? Date.now
  const ctl = new AbortController()
  let spent = 0
  let last = now()
  const timer = setInterval(() => {
    const t = now()
    spent += Math.min(Math.max(0, t - last), tick * 2)
    last = t
    if (spent >= ms) {
      clearInterval(timer)
      ctl.abort(new DOMException('The request took too long.', 'TimeoutError'))
    }
  }, tick)
  ;(timer as { unref?: () => void }).unref?.()
  return { signal: ctl.signal, done: () => clearInterval(timer), spentMs: () => spent }
}

// A readout's refresh that runs only while the window is on screen (CPU in front, 22 Nov 2026; the owner confirmed:
// status readouts refresh less often and only while on screen). Hidden (minimised, behind the tray), it skips its
// turns; shown again, it refreshes at once if a turn was missed, then keeps its rhythm. Returns the stop function.
//
//   useEffect(() => everyWhileShown(load, READOUT_MS), [projectId])

/** How far apart the chat header's readouts (the context meter, keep-warm, helpers' context) refresh by themselves. */
export const READOUT_MS = 30_000

export function everyWhileShown(fn: () => void, ms: number): () => void {
  let last = Date.now()
  const run = () => {
    last = Date.now()
    fn()
  }
  const timer = setInterval(() => {
    if (!document.hidden) run()
  }, ms)
  const shown = () => {
    if (!document.hidden && Date.now() - last >= ms) run()
  }
  document.addEventListener('visibilitychange', shown)
  return () => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', shown)
  }
}

// A divider drag, frame by frame (the bar between the chat and the Threads side, the sidebar's edge, the lines
// between the sidebar's sections). Kept here (no DOM, no React) so tests can check it.
//
// Why it is built this way: a drag used to set React state on every pointer move, which re-rendered the whole
// window (the Threads list with all its cards, the chat, the sidebar) once per move. On a busy PC one of those
// renders took longer than a frame, so the bar fell behind the pointer and then jumped to catch up. Now:
//   - moves only note the newest pointer position; at most one size is worked out and drawn per animation frame
//     (`frame`, which writes the size straight onto the page, so the panels still re-flow live but React does
//     nothing), and only when it changed
//   - the size is measured from where the drag began (`valueAt` gets the pointer's distance from the press), so
//     the bar keeps the same offset under the pointer from the first frame: no jump on the first move
//   - the size is clamped by `valueAt` itself, so past a limit the bar just holds still at it (no snap back)
//   - letting go draws the last position at once and commits it once (`commit`: React state and the saved size),
//     only if the pointer actually moved: a plain click or a double-click never saves a size

export interface FrameClock {
  request(run: () => void): number
  cancel(id: number): void
}

export interface DragFramesOptions<V> {
  /** The size for a pointer this far (px) from where the drag began, already clamped to its limits. */
  valueAt: (delta: number) => V
  /** Draw this size now (straight onto the page, no React). Called at most once per frame, only on a change. */
  frame: (value: V) => void
  /** The drag is over: keep this size (React state, saved). Called once, only if the pointer moved. */
  commit: (value: V) => void
  /** Two sizes are the same (default: ===). */
  same?: (a: V, b: V) => boolean
  clock: FrameClock
}

export interface DragFrames<V> {
  /** A pointer move to `delta` px from where the drag began. */
  move: (delta: number) => void
  /** The drag ended (pointer up, cancel, lost capture, blur, Esc): draw and commit what was dragged to. */
  end: (delta?: number) => void
  /** Whether it has ended. */
  readonly done: boolean
}

export function dragFrames<V>(opts: DragFramesOptions<V>): DragFrames<V> {
  const same = opts.same ?? ((a: V, b: V) => a === b)
  let pending: number | null = null // the newest move not drawn yet
  let ticket: number | null = null
  let shown: V | undefined
  let hasShown = false
  let moved = false
  let done = false
  const draw = (delta: number) => {
    const value = opts.valueAt(delta)
    if (hasShown && same(value, shown as V)) return
    shown = value
    hasShown = true
    opts.frame(value)
  }
  const onFrame = () => {
    ticket = null
    if (done || pending === null) return
    const delta = pending
    pending = null
    draw(delta)
  }
  return {
    move(delta) {
      if (done || !Number.isFinite(delta)) return
      moved = true
      pending = delta
      if (ticket === null) ticket = opts.clock.request(onFrame)
    },
    end(delta) {
      if (done) return
      done = true
      if (ticket !== null) opts.clock.cancel(ticket)
      ticket = null
      if (delta !== undefined && Number.isFinite(delta) && (moved || delta !== 0)) {
        moved = true
        pending = delta
      }
      if (pending !== null) draw(pending)
      pending = null
      if (moved && hasShown) opts.commit(shown as V)
    },
    get done() {
      return done
    }
  }
}

// Next steps: the "send" line. Clicking Send on a step in the Next steps tab puts
// it in its chat's own first-in-first-out line here instead of pushing it into
// the chat at once. The head goes to the chat only when the chat can take it
// (its turn has ended, nothing is held, and no message of yours is queued
// ahead), and the next one waits until that one has been taken and the chat is
// idle again. So steps arrive one at a time, in click order, and never in the
// middle of a turn.
//
// Memory only, by decision: the line is cleared when Evani.App restarts. That
// loses nothing, because a step stays an open step in the list until it is
// actually handed over (it is marked sent at that moment, not when you clicked),
// so after a restart it is simply back to unsent. The same goes for a failed
// hand-over: the step stays open (unsent) and the error is reported.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// without Electron (tests/stepSendQueue.test.mjs). stepSendQueue.ts wires it up.
// No runtime imports.

export interface StepSendDeps {
  // Can this chat take a message right now (idle, started, not held, nothing queued ahead)?
  idle(projectId: string): boolean
  // Is this still an open (unsent) step? Steps done, dismissed or sent another way are dropped.
  isOpen(projectId: string, stepId: string): boolean
  // Hand the step to the chat (mark it sent, send it). Throws if it can't; it must leave the step unsent then.
  dispatch(projectId: string, stepId: string): Promise<void> | void
  // The line changed (show it in the tab).
  changed(projectId: string): void
  // A hand-over failed; the step is back to unsent and dropped from the line.
  failed?(projectId: string, stepId: string, error: unknown): void
}

export function createStepSendQueue(d: StepSendDeps) {
  const lines = new Map<string, string[]>() // project id -> step ids, first to go first
  const pumping = new Set<string>() // projects with a hand-over under way (one at a time)

  const line = (projectId: string): string[] => {
    let ids = lines.get(projectId)
    if (!ids) lines.set(projectId, (ids = []))
    return ids
  }

  // The steps waiting, in order (only ones that are still open).
  function ids(projectId: string): string[] {
    return (lines.get(projectId) ?? []).filter((id) => d.isOpen(projectId, id))
  }

  // Send clicked. Already waiting: keeps its place. Goes at once if the chat is idle and nothing is ahead.
  function enqueue(projectId: string, stepId: string): string[] {
    if (!d.isOpen(projectId, stepId)) return ids(projectId)
    const l = line(projectId)
    if (!l.includes(stepId)) l.push(stepId)
    d.changed(projectId)
    void pump(projectId)
    return ids(projectId)
  }

  // Taken out of the line before it went; the step simply stays unsent.
  function remove(projectId: string, stepId: string): string[] {
    const l = lines.get(projectId)
    if (l?.includes(stepId)) {
      lines.set(projectId, l.filter((id) => id !== stepId))
      d.changed(projectId)
    }
    return ids(projectId)
  }

  // Hand over the head of the line if the chat is ready. Called on a Send click
  // and on every "chat is ready for more" event (a turn ended, the chat started,
  // a hold lifted), never on a timer.
  async function pump(projectId: string): Promise<void> {
    if (pumping.has(projectId)) return
    pumping.add(projectId)
    try {
      for (;;) {
        const l = lines.get(projectId)
        const head = l?.[0]
        if (head === undefined) return
        if (!d.isOpen(projectId, head)) {
          l!.shift() // gone from the list (done, dismissed, sent another way)
          d.changed(projectId)
          continue
        }
        if (!d.idle(projectId)) return
        try {
          await d.dispatch(projectId, head)
        } catch (e) {
          d.failed?.(projectId, head, e)
        }
        // Whatever happened, this one is no longer waiting (sent, or back to unsent).
        const now = lines.get(projectId)
        if (now?.[0] === head) now.shift()
        else if (now) lines.set(projectId, now.filter((id) => id !== head))
        d.changed(projectId)
      }
    } finally {
      pumping.delete(projectId)
    }
  }

  return { enqueue, remove, ids, pump, position: (projectId: string, stepId: string) => ids(projectId).indexOf(stepId) + 1 }
}

export type StepSendQueue = ReturnType<typeof createStepSendQueue>

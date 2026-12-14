// Whether (and why) work is paused right now, for parts of Evani.App that
// start work by themselves: the scheduler (scheduleControl.ts) and the Next
// steps review (nextsteps.ts). Restart & update / Pause all and quit
// (pauseControl.ts) pause everything; a usage pause (usagePauseControl.ts)
// pauses one account's projects. They register here, so the readers need no
// imports of theirs (no import cycles). No imports.

type Lookup = (projectId?: string) => string | null
const lookups: Lookup[] = []

export function addPauseLookup(lookup: Lookup): void {
  lookups.push(lookup)
}

// Why nothing may start (in `projectId`, if given) right now, or null.
export function pausedWhy(projectId?: string): string | null {
  for (const lookup of lookups) {
    try {
      const why = lookup(projectId)
      if (why) return why
    } catch {
      // A lookup's problem isn't the caller's.
    }
  }
  return null
}

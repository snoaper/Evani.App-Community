// Holding workers to the Acceptance format ("Done means checked", src/shared/doneCheck.ts).
//
// Before a finished worker's ready card is raised, its report's "Acceptance:" block is
// checked against the brief's criteria (acceptanceProblems): missing, fewer lines than
// criteria, or lines with no plain description or no evidence. Then, once per thread, the
// worker is sent back to restate it in the exact format (acceptanceRestateText), the same
// pattern as "Restate your decision for the user" (cardRestateCore.ts), and the card waits
// for its reply. Its next report raises the card whatever it says: never a second send-back.
// The wait is bounded (WAIT_MS); a send that fails raises the card at once.
//
// Plain rules, no model of its own. In memory only (a restart forgets an open wait; the
// card is then raised as it stands). Electron-free: attention.ts wires it up;
// tests/acceptanceRestate.test.mjs drives it directly.

import { acceptanceProblems, acceptanceRestateText } from '../shared/doneCheck'

export const WAIT_MS = 15 * 60_000

export interface AcceptanceRunIn {
  projectId: string
  agentId: string
  endedAt: number
  continues?: string // the run this one carries on (a send-back to that one counts for this thread)
  report: string
  criteria: readonly string[] // the brief's acceptance criteria (briefCriteria)
  exactCount?: boolean // false: several workers share the brief, so fewer lines is fine
}

export interface AcceptanceRestateDeps {
  send(projectId: string, agentId: string, text: string): void | Promise<void>
  recheck(projectId: string, ms: number): void // look at the project's threads again after ms
  now(): number
}

interface Sent {
  endedAt: number
  at: number
  failed?: boolean
}

const keyOf = (projectId: string, agentId: string) => `${projectId}\n${agentId}`

export function createAcceptanceRestate(d: AcceptanceRestateDeps) {
  const sent = new Map<string, Sent>()
  return {
    // true: don't raise its ready card yet (it was just sent back, or its reply is awaited).
    hold(t: AcceptanceRunIn): boolean {
      const key = keyOf(t.projectId, t.agentId)
      const prior = sent.get(key) ?? (t.continues ? sent.get(keyOf(t.projectId, t.continues)) : undefined)
      if (prior) return prior.endedAt === t.endedAt && !prior.failed && d.now() - prior.at < WAIT_MS
      const problems = acceptanceProblems(t.report, t.criteria, t.exactCount !== false)
      if (!problems.length) return false
      const entry: Sent = { endedAt: t.endedAt, at: d.now() }
      sent.set(key, entry)
      d.recheck(t.projectId, WAIT_MS + 1000) // no reply in time: the card as it stands
      void Promise.resolve()
        .then(() => d.send(t.projectId, t.agentId, acceptanceRestateText(problems, t.criteria)))
        .catch(() => {
          entry.failed = true
          d.recheck(t.projectId, 0)
        })
      return true
    },

    // Sent back once already (this run).
    sentBack(projectId: string, agentId: string): boolean {
      return sent.has(keyOf(projectId, agentId))
    }
  }
}

export type AcceptanceRestate = ReturnType<typeof createAcceptanceRestate>

// The lines that keep a running session's publishing rule true (ASK-25). A session's rules are written when it starts,
// with ASK-25 in them only while publishing goes ahead without asking (src/shared/bypass.ts publishGoesAhead); the owner
// can flip the switch, or the chat's mode, while it runs. Evani.App's own gates follow the switch at every step whatever
// a session was told; these lines only stop an agent asking needlessly, or publishing with a stale go-ahead.
// Pure, so tests/publishSwitch.test.mjs checks it.

import { PUBLISH_SWITCH_NOW } from './bible/cards'

/**
 * The orchestrator's turn: the line to add when the state changed since this session last saw it ('' otherwise).
 * `seen`: per project, "<session>\n<state>". A new session is only recorded: its rules were just written with this state.
 */
export function freshPublishLine(seen: Map<string, string>, projectId: string, session: string, free: boolean): string {
  const now = `${session}\n${free ? 'free' : 'asks'}`
  const before = seen.get(projectId)
  seen.set(projectId, now)
  if (!before || before.split('\n')[0] !== session || before === now) return ''
  return PUBLISH_SWITCH_NOW(free)
}

/** A worker starting from rules written earlier (`written`: the state then): the line when its own state now differs. */
export function workerPublishLine(written: boolean | undefined, free: boolean): string {
  if (written === undefined) return free ? PUBLISH_SWITCH_NOW(true) : ''
  return written === free ? '' : PUBLISH_SWITCH_NOW(free)
}

// The Artifact tool gate: a PreToolUse hook (it runs in every permission mode,
// bypass included) that holds each outward Artifact call (publishing a page to
// claude.ai, adding files to one, deleting them) until the user clicks Publish on
// its card. The rules (src/shared/publishGuard.ts has the words):
//   - Only the user's own click on the card allows it (answered(), called from the
//     window's answer and nothing else). No agent, tool, EVANI AI or "I'm away" decision
//     reaches it: the card's source is not one of the sources decided while away.
//   - The one exception is the user's own setting: a project on Bypass permissions with
//     "On Bypass, still ask before publishing something live" turned off goes ahead with
//     no card (src/shared/bypass.ts). It is on unless the user turns it off.
//   - The owner's own typed message that named it ("publish it", Stage 6 T4, src/main/ownerGrants.ts, switch
//     tools.ownerWord) is that click: it goes ahead with no card, also while they're away. Only the owner-message
//     intake makes such a grant; nothing an agent, a page or a tool says does.
//   - While the user is away, or Burn mode is on, it is refused at once (no card).
//   - Anything else (no answer in time, the work paused or stopped, the call
//     cancelled) is a refusal too.
// A click answers "allow" in the hook itself, so Claude Code does not ask a second time.
// No Electron imports, so tests/publishGate.test.mjs runs it in Node.

import { PUBLISH_REFUSED, publishCardOf, publishKind, type PublishCard } from '../shared/publishGuard'

export interface PublishAsk {
  key: string
  projectId: string
  agentId: string
  card: PublishCard
}

export interface PublishGateDeps {
  away(): boolean // "I'm away" is on
  burning(projectId: string): boolean
  // The project's chat is on Bypass and you turned off "On Bypass, still ask before publishing
  // something live" (Settings › Safety, src/shared/bypass.ts): it goes ahead with no card.
  bypassSkips?(projectId: string): boolean
  // CEO mode is on and the owner holds something in the project, or his holds there aren't known yet (OWN-13, the fourth
  // review's M1): the step asks, so its permission card waits for his own click (chat.ts never lets an answer made for
  // him allow it); the switch's go-ahead and "I'm away" don't apply. Throws: held.
  ceoHeld?(projectId: string): boolean
  // The page's size and start, if it can be read.
  readPage(input: Record<string, unknown>, cwd: string | undefined): { bytes?: number; head?: string } | undefined
  // Put the card in front of the user. Returns false when it can't be shown.
  ask(ask: PublishAsk): boolean
  // Close the card without an answer (the reason is shown on it).
  close(key: string, why: string): void
  waitMs(): number
  later(ms: number, fn: () => void): () => void
  newId(): string
  log?(message: string): void
  // Stage 6 T4: the owner's typed word named this step: the line to say ("Approved by your message at 14:02."), or null.
  ownerWord?(projectId: string, agentId: string, tool: string, input: unknown): string | null
}

interface Waiter {
  projectId: string
  agentId: string
  step?: string
  finish(allow: boolean, reason?: string): void
}

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })
const ask = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'ask' as const, permissionDecisionReason: reason } })
const allow = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const, permissionDecisionReason: reason } })

export const PUBLISH_CEO_HELD =
  'CEO mode leaves publishing to the owner while he holds something in this project, or his holds aren’t known yet (OWN-13): this step waits for his own click on its card. Carry on with everything that doesn’t need it.'

export const publishKey = (projectId: string, id: string) => `publish:${projectId}:${id}`

export function createPublishGate(d: PublishGateDeps) {
  const waiting = new Map<string, Waiter>()

  // A hook event from a project's orchestrator or one of its workers: {} or a PreToolUse answer.
  // `projectId` null: a chat with no project to ask in (refused).
  async function hook(projectId: string | null, input: any, signal?: AbortSignal): Promise<object> {
    if (input?.hook_event_name !== 'PreToolUse') return {}
    const kind = publishKind(input.tool_name, input.tool_input)
    if (!kind) return {}
    const agentId = String(input.agent_id || 'orchestrator')
    const who = `${projectId ?? 'no project'}/${agentId}`
    if (!projectId) return deny(PUBLISH_REFUSED.nowhere)
    if (d.burning(projectId)) {
      d.log?.(`Refused ${input.tool_name} (${kind}) in Burn mode: ${who}`)
      return deny(PUBLISH_REFUSED.burn)
    }
    // The owner's own message named it (Stage 6 T4): no card, also while away; Burn mode above still refuses.
    // Only the publish itself: adding files to a page or deleting them is never widened from "publish it".
    const said = kind === 'publish' ? d.ownerWord?.(projectId, agentId, String(input.tool_name ?? ''), input.tool_input) : null
    if (said) {
      d.log?.(`Allowed ${input.tool_name} (${kind}) by the owner's message: ${who}`)
      return allow(`${said} The owner's own message asked for this.`)
    }
    // CEO mode while he holds something here (or his holds aren't known): one card, the step's own, only his click.
    let held = false
    try {
      held = !!d.ceoHeld?.(projectId)
    } catch {
      held = true
    }
    if (held) {
      d.log?.(`Held ${input.tool_name} (${kind}) for the owner in CEO mode (his holds): ${who}`)
      return ask(PUBLISH_CEO_HELD)
    }
    // No card to wait for, so "I'm away" doesn't refuse it either; Burn mode still does.
    if (d.bypassSkips?.(projectId)) {
      d.log?.(`Allowed ${input.tool_name} (${kind}) on Bypass with publish asks off: ${who}`)
      return allow('Bypass permissions, and the user chose not to be asked before publishing.')
    }
    if (d.away()) {
      d.log?.(`Refused ${input.tool_name} (${kind}) while away: ${who}`)
      return deny(PUBLISH_REFUSED.away)
    }
    const given = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>
    const card = publishCardOf(input.tool_name, given, kind === 'publish' ? d.readPage(given, typeof input.cwd === 'string' ? input.cwd : undefined) : undefined)
    if (!card) return {}
    const key = publishKey(projectId, String(input.tool_use_id || d.newId()))
    if (waiting.has(key)) return deny(PUBLISH_REFUSED.declined)
    return new Promise((resolve) => {
      let cancelTimer = () => {}
      let removeAbort = () => {}
      let settled = false
      const finish = (ok: boolean, reason?: string) => {
        if (settled) return
        settled = true
        waiting.delete(key)
        cancelTimer()
        removeAbort()
        if (ok) resolve(allow('The user clicked Publish.'))
        else resolve(deny(reason ?? PUBLISH_REFUSED.declined))
      }
      waiting.set(key, { projectId, agentId, ...(input.tool_use_id ? { step: String(input.tool_use_id) } : {}), finish })
      if (!d.ask({ key, projectId, agentId, card })) return finish(false, PUBLISH_REFUSED.nowhere)
      cancelTimer = d.later(d.waitMs(), () => {
        d.close(key, 'No answer in time, so it was not published.')
        finish(false, PUBLISH_REFUSED.timeout)
      })
      // The call was cancelled (the turn stopped): nobody waits for the answer any more.
      if (signal) {
        const onAbort = () => {
          d.close(key, 'The step was cancelled, so nothing was published.')
          finish(false, PUBLISH_REFUSED.released)
        }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
  }

  // The user's click on the card (the only thing that allows a call). Anything else
  // that closes the card (dismissed by a restart, settled) refuses.
  function answered(key: string, clickedPublish: boolean): boolean {
    const w = waiting.get(key)
    if (!w) return false
    w.finish(clickedPublish, clickedPublish ? undefined : PUBLISH_REFUSED.declined)
    return true
  }

  // The card closed some other way (the project was removed, work was removed...).
  function closed(key: string): void {
    waiting.get(key)?.finish(false, PUBLISH_REFUSED.released)
  }

  // Work paused or stopped: refuse what's waiting (in `projectIds` only, if given; only `agentId`'s, if given).
  // Returns the steps (tool_use ids) they were for.
  function release(projectIds?: string[], agentId?: string): string[] {
    const steps: string[] = []
    for (const [key, w] of [...waiting]) {
      if (projectIds && !projectIds.includes(w.projectId)) continue
      if (agentId && w.agentId !== agentId) continue
      if (w.step) steps.push(w.step)
      d.close(key, 'The work was paused or stopped, so nothing was published.')
      w.finish(false, PUBLISH_REFUSED.released)
    }
    return steps
  }

  return { hook, answered, closed, release, waiting: () => waiting.size, isWaiting: (key: string) => waiting.has(key) }
}

export type PublishGate = ReturnType<typeof createPublishGate>
